import { Routes } from '@angular/router';

export const OWNER_PORTAL_CHILD_ROUTES: Routes = [
  {
    path: '',
    loadComponent: () => import('./portal-dashboard/portal-dashboard.component').then(m => m.PortalDashboardComponent),
    children: [
      { path: '', redirectTo: 'resumen', pathMatch: 'full' },
      {
        path: 'resumen',
        loadComponent: () => import('./portal-summary/portal-summary.component').then(m => m.PortalSummaryComponent),
      },
      {
        path: 'pagos',
        loadComponent: () => import('./portal-payments/portal-payments.component').then(m => m.PortalPaymentsComponent),
      },
      {
        path: 'historial',
        loadComponent: () => import('./portal-history/portal-history.component').then(m => m.PortalHistoryComponent),
      },
      {
        path: 'perfil',
        loadComponent: () => import('./portal-profile/portal-profile.component').then(m => m.PortalProfileComponent),
      },
    ],
  },
];

export const OWNER_PORTAL_ROUTES: Routes = [
  {
    path: 'login',
    loadComponent: () => import('./portal-login/portal-login.component').then(m => m.PortalLoginComponent),
  },
  ...OWNER_PORTAL_CHILD_ROUTES,
];
