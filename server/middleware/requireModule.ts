import type { NextFunction, Request, Response } from 'express';
import { isModuleActive, type ExtraModule } from '../config/modules.js';

function deny(res: Response): void {
  res.status(403).json({ error: 'Módulo não contratado.', code: 'MODULE_DISABLED' });
}

export function requireModule(module: ExtraModule) {
  return (_req: Request, res: Response, next: NextFunction): void => {
    if (isModuleActive(module)) next();
    else deny(res);
  };
}

/** Mantém a leitura (o Inbox precisa dela no handoff) e bloqueia alterações. */
export function requireModuleForWrites(module: ExtraModule) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (req.method === 'GET' || req.method === 'HEAD' || isModuleActive(module)) next();
    else deny(res);
  };
}
