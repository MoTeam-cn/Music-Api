// GET /v1/source：能力矩阵 + 禁用列表。

import type { RouteContext, RouteResult } from '../router.ts';

export async function sourceRoute(ctx: RouteContext): Promise<RouteResult> {
  return {
    data: {
      capability: ctx.providers.capabilityMatrix(),
      disable: ctx.config.sourceDisable,
    },
  };
}
