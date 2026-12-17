import { VERSION } from '../config.ts';
import { openapiDocument } from '../docs/index.ts';
import { staticResponse } from '../http/static.ts';
import { homePage } from '../web/index.ts';
import type { RouteResult } from '../router.ts';

const home = staticResponse(
  homePage(VERSION), 'text/html; charset=utf-8',
  'public, max-age=600, s-maxage=3600, stale-while-revalidate=86400',
  [new URL('../web/home.html', import.meta.url)],
);
const openapi = staticResponse(
  JSON.stringify(openapiDocument(VERSION)), 'application/json; charset=utf-8',
  'public, max-age=3600, s-maxage=86400, stale-while-revalidate=604800',
  [new URL('../docs/openapi.json', import.meta.url)],
);

export async function homeRoute(): Promise<RouteResult> {
  return { raw: home };
}

export async function openapiRoute(): Promise<RouteResult> {
  return { raw: openapi };
}
