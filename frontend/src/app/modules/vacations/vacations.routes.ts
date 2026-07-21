import { Routes } from '@angular/router';
import { permissionGuard } from '../../core/guards/auth.guard';

export const VACATION_ROUTES: Routes = [
  {
    path: '',
    canActivate: [permissionGuard('vacations.view')],
    loadComponent: () => import('./vacation-list/vacation-list.component').then(m => m.VacationListComponent),
  },
];
