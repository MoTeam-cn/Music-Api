import { sdkEntry, sdkModules, sdkTypes } from '../sdk/index.ts';
import type { RouteDef, RouteResult } from '../router.ts';

export async function sdkRoute(): Promise<RouteResult> {
  return { raw: sdkEntry };
}

export async function sdkTypesRoute(): Promise<RouteResult> {
  return { raw: sdkTypes };
}

export function sdkModuleRoutes(): RouteDef[] {
  return sdkModules.map(({ path, raw }) => ({ path, raw: true, handler: async () => ({ raw }) }));
}
