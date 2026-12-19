export interface HistoryPart {
  kind: 'text' | 'image' | 'data' | 'reasoning' | 'tool';
  text: string;
  label?: string;
}
export interface HistoryRecord {
  role: string;
  knownRole: boolean;
  toolCallId: string;
  parts: HistoryPart[];
}
export declare function parseHistory(history: unknown): unknown[];
export declare function historyRecords(history: unknown): HistoryRecord[];
