import { Routes } from '@angular/router';
import { permissionGuard } from '../../core/guards/auth.guard';

export const LABOR_OBLIGATION_ROUTES: Routes = [
  {
    path: '',
    canActivate: [permissionGuard('labor_obligations.view')],
    loadComponent: () =>
      import('./labor-obligations-list/labor-obligations-list.component').then(
        m => m.LaborObligationsListComponent
      ),
  },
  {
    path: 'catalog',
    canActivate: [permissionGuard('labor_obligations.view')],
    loadComponent: () =>
      import('./obligation-catalog/obligation-catalog.component').then(
        m => m.ObligationCatalogComponent
      ),
  },
  {
    path: 'payments',
    canActivate: [permissionGuard('labor_obligations.view')],
    loadComponent: () =>
      import('./obligation-payments/obligation-payments.component').then(
        m => m.ObligationPaymentsComponent
      ),
  },
];
