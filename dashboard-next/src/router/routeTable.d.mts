export interface RouteTableEntry {
  name?: string;
  path: string;
  component?: string;
  phase?: string;
  titleKey?: string;
  redirect?: unknown;
  meta?: Record<string, unknown>;
  props?: Record<string, unknown> | boolean;
  children?: RouteTableEntry[];
}
export const EXTENSION_ROUTE_NAME: string;
export const EXTENSION_DETAILS_ROUTE_NAME: string;
export const PLUGIN_VIEW_ROUTE_NAME: string;
export const PLUGIN_VIEW_ROUTE_PATH: string;
export const NOT_FOUND_ROUTE_NAME: string;
export const NOT_FOUND_ROUTE_PATH: string;
export const mainRoutes: RouteTableEntry;
export const authRoutes: RouteTableEntry;
export const chatBoxRoutes: RouteTableEntry;
export const routeTable: RouteTableEntry[];
export function flattenRoutes(
  routes?: RouteTableEntry[],
  parentPath?: string,
): RouteTableEntry[];
