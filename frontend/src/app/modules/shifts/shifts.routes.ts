import { Routes } from '@angular/router';
import { permissionGuard } from '../../core/guards/auth.guard';

export const SHIFT_ROUTES: Routes = [
  {
    path: '',
    canActivate: [permissionGuard('shifts.view')],
    loadComponent: () => import('./shift-calendar/shift-calendar.component').then(m => m.ShiftCalendarComponent),
  },
];
