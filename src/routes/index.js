// 路由表：按「METHOD + 路径」精确匹配分发，避免长串 if (url.pathname === ...) 分支。
import { agentRoutes } from './agent.js';
import { apiRoutes } from './api.js';
import { handleStatic } from './static.js';

const routes = new Map();
for (const route of [...agentRoutes, ...apiRoutes]) {
  const key = `${route.method} ${route.path}`;
  if (routes.has(key)) throw new Error(`重复的 HTTP 路由：${key}`);
  routes.set(key, route.handler);
}

/** 返回匹配到的处理函数，未匹配返回 undefined。 */
export function findRoute(method, pathname) {
  return routes.get(`${method} ${pathname}`);
}

export { handleStatic };
export const routeCount = routes.size;
