import fs from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { ConfigLoader } from '../src/config/loader.js';
import { rebaseDataPath, resolveDataDir, seedDataDir } from '../src/core/data-dir.js';
import { createNullLogger } from '../src/core/logger.js';
import { SqliteStorage } from '../src/storage/sqlite.js';
export interface PreflightResult{rootDir:string;dataDir:string;nodeMajor:number;bots:number;storage:{driver:string;path:string;checked:boolean};writableDirectories:string[];}
export interface PreflightOptions{/** DATA_DIR; explicit wins, then MOHO_DATA_DIR, then `<rootDir>/data`. */dataDir?:string;}
async function writable(dir:string){await fs.mkdir(dir,{recursive:true});const probe=path.join(dir,`.mohobot-write-probe-${process.pid}-${Date.now()}`);try{await fs.writeFile(probe,'',{flag:'wx',mode:0o600});}finally{await fs.rm(probe,{force:true});}}
/**
 * Preflight mirrors Runtime.boot's path resolution: seed an external
 * DATA_DIR from the tracked templates, probe the DATA_DIR subdirectories
 * (plus APP_ROOT `logs/`, which has not migrated yet), then load config
 * from DATA_DIR and open the rebased SQLite path. With no MOHO_DATA_DIR
 * every path is the historical `<root>/data/...`.
 */
export async function runPreflight(root=process.cwd(),nodeVersion=process.version,options:PreflightOptions={}):Promise<PreflightResult>{const rootDir=path.resolve(root);const nodeMajor=Number.parseInt(nodeVersion.replace(/^v/,'').split('.')[0]??'',10);if(!Number.isSafeInteger(nodeMajor)||nodeMajor<22)throw new Error(`Node.js 22 or newer is required; found ${nodeVersion}`);await fs.access(path.join(rootDir,'package-lock.json'));const dataDir=resolveDataDir({rootDir,dataDir:options.dataDir});await seedDataDir({rootDir,dataDir});const writableDirectories=[dataDir,path.join(dataDir,'backups'),path.join(dataDir,'runtime'),path.join(rootDir,'logs')];for(const dir of writableDirectories)await writable(dir);const config=await new ConfigLoader({rootDir,dataDir,logger:createNullLogger()}).load();if(config.bots.length===0)throw new Error('configuration resolved zero runnable bots');const storagePath=config.global.storage.path===':memory:'?':memory:':rebaseDataPath(config.global.storage.path,{rootDir,dataDir});let checked=false;if(config.global.storage.driver==='sqlite'){const storage=new SqliteStorage({path:storagePath,logger:createNullLogger()});await storage.init();await storage.close();checked=true;}return{rootDir,dataDir,nodeMajor,bots:config.bots.length,storage:{driver:config.global.storage.driver,path:storagePath,checked},writableDirectories};}
if(process.argv[1]&&path.resolve(process.argv[1])===path.resolve(fileURLToPath(import.meta.url))){runPreflight().then(r=>console.log(`Preflight passed: Node ${r.nodeMajor}, ${r.bots} bot(s), dataDir ${r.dataDir}, storage ${r.storage.driver}${r.storage.checked?' checked':''}.`)).catch((error:unknown)=>{console.error(`Preflight failed: ${error instanceof Error?error.message:String(error)}`);process.exitCode=1;});}
