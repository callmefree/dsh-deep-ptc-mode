// Wire the headless service and its HTTP routes into the Deep PTC profile layer.

import { createHeadlessService } from './service.mjs';
import { installHeadlessRoutes } from './routes.mjs';

export function installHeadless(ctx, options = {}) {
  const logger = options.logger ?? ctx?.logger;
  const service = createHeadlessService(ctx, { ...options, logger });
  ctx.effect(() => () => { service.dispose(); }, 'Deep PTC: headless service');
  ctx.inject(['webServer'], child => child.effect(() => installHeadlessRoutes(child, service, { logger })));
  service.start();
  return service;
}
