import { Routes } from '@angular/router';
import { authGuard, permissionGuard } from './core/guards/auth.guard';

export const routes: Routes = [
  {
    path: 'auth',
    loadChildren: () => import('./modules/auth/auth.routes').then(m => m.AUTH_ROUTES),
  },
  {
    path: 'portal',
    loadChildren: () => import('./modules/owner-portal/owner-portal.module').then(m => m.OwnerPortalModule),
  },
  {
    path: '',
    canActivate: [authGuard],
    loadComponent: () => import('./layout/app-layout.component').then(m => m.AppLayoutComponent),
    children: [
      {
        path: '',
        pathMatch: 'full',
        loadComponent: () => import('./core/components/default-redirect.component').then(m => m.DefaultRedirectComponent),
      },
      {
        path: 'dashboard',
        canActivate: [permissionGuard('dashboard.view')],
        loadComponent: () => import('./modules/dashboard/dashboard.component').then(m => m.DashboardComponent),
      },
      {
        path: 'cliente',
        canActivate: [permissionGuard('owner_portal.view')],
        loadChildren: () => import('./modules/owner-portal/owner-portal.routes').then(m => m.OWNER_PORTAL_CHILD_ROUTES),
      },
      {
        path: 'employees',
        loadChildren: () => import('./modules/employees/employees.routes').then(m => m.EMPLOYEE_ROUTES),
      },
      {
        path: 'payroll',
        canActivate: [permissionGuard('payroll.view')],
        loadChildren: () => import('./modules/payroll/payroll.routes').then(m => m.PAYROLL_ROUTES),
      },
      {
        path: 'labor-obligations',
        canActivate: [permissionGuard('labor_obligations.view')],
        loadChildren: () => import('./modules/labor-obligations/labor-obligations.routes').then(m => m.LABOR_OBLIGATION_ROUTES),
      },
      {
        path: 'vacations',
        loadChildren: () => import('./modules/vacations/vacations.routes').then(m => m.VACATION_ROUTES),
      },
      {
        path: 'shifts',
        loadChildren: () => import('./modules/shifts/shifts.routes').then(m => m.SHIFT_ROUTES),
      },
      {
        path: 'announcements',
        loadChildren: () => import('./modules/announcements/announcements.routes').then(m => m.ANNOUNCEMENT_ROUTES),
      },
      {
        path: 'condominium',
        canActivate: [permissionGuard('condo_dashboard.view')],
        loadChildren: () => import('./modules/condominium/condominium.routes').then(m => m.CONDOMINIUM_ROUTES),
      },
      {
        path: 'security',
        canActivate: [permissionGuard('roles.view')],
        loadChildren: () => import('./modules/security/security.module').then(m => m.SecurityModule),
      },
    ],
  },
  { path: '**', redirectTo: '' },
];
