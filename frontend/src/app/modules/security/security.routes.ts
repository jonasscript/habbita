import { Routes } from '@angular/router';
import { permissionGuard } from '../../core/guards/auth.guard';

export const SECURITY_ROUTES: Routes = [
  { path: '', redirectTo: 'roles', pathMatch: 'full' },
  {
    path: 'roles',
    canActivate: [permissionGuard('roles.view')],
    loadComponent: () => import('./security-roles/security-roles.component').then(m => m.SecurityRolesComponent),
  },
  {
    path: 'permissions',
    canActivate: [permissionGuard('permissions.view')],
    loadComponent: () => import('./security-permissions/security-permissions.component').then(m => m.SecurityPermissionsComponent),
  },
  {
    path: 'role-permissions',
    canActivate: [permissionGuard('role_permissions.view')],
    loadComponent: () => import('./security-role-permissions/security-role-permissions.component').then(m => m.SecurityRolePermissionsComponent),
  },
  {
    path: 'menu-options',
    canActivate: [permissionGuard('menu_options.view')],
    loadComponent: () => import('./security-menu-options/security-menu-options.component').then(m => m.SecurityMenuOptionsComponent),
  },
  {
    path: 'role-menu-options',
    canActivate: [permissionGuard('role_menu_options.view')],
    loadComponent: () => import('./security-role-menu-options/security-role-menu-options.component').then(m => m.SecurityRoleMenuOptionsComponent),
  },
  {
    path: 'login-attempts',
    canActivate: [permissionGuard('login_attempts.view')],
    loadComponent: () => import('./security-login-attempts/security-login-attempts.component').then(m => m.SecurityLoginAttemptsComponent),
  },
  {
    path: 'api-rate-limits',
    canActivate: [permissionGuard('api_rate_limits.view')],
    loadComponent: () => import('./security-api-rate-limits/security-api-rate-limits.component').then(m => m.SecurityApiRateLimitsComponent),
  },
];
