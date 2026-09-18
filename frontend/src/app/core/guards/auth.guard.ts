import { inject } from '@angular/core';
import { CanActivateFn, Router } from '@angular/router';
import { AuthService } from '../services/auth.service';
import { UserRole } from '../../shared/models/models';

export const authGuard: CanActivateFn = () => {
  const auth = inject(AuthService);
  const router = inject(Router);
  if (auth.isLoggedIn) return true;
  router.navigate(['/auth/login']);
  return false;
};

export const roleGuard = (...roles: UserRole[]): CanActivateFn => {
  return (_route, state) => {
    const auth = inject(AuthService);
    const router = inject(Router);
    if (auth.hasRole(...roles)) return true;
    router.navigate([auth.defaultRoute === state.url ? '/auth/login' : auth.defaultRoute]);
    return false;
  };
};

export const permissionGuard = (permission: string): CanActivateFn => {
  return (_route, state) => {
    const auth = inject(AuthService);
    const router = inject(Router);
    if (auth.hasPermission(permission)) return true;
    router.navigate([auth.defaultRoute === state.url ? '/auth/login' : auth.defaultRoute]);
    return false;
  };
};

/**
 * Permite transiciones de componentes renombrados sin bloquear sesiones que
 * aún conservan el permiso anterior hasta que se renueven.
 */
export const anyPermissionGuard = (...permissions: string[]): CanActivateFn => {
  return (_route, state) => {
    const auth = inject(AuthService);
    const router = inject(Router);
    if (permissions.some(permission => auth.hasPermission(permission))) return true;
    router.navigate([auth.defaultRoute === state.url ? '/auth/login' : auth.defaultRoute]);
    return false;
  };
};
