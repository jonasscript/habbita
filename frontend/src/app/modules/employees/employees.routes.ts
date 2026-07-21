import { Routes } from '@angular/router';
import { permissionGuard } from '../../core/guards/auth.guard';

export const EMPLOYEE_ROUTES: Routes = [
  {
    path: '',
    canActivate: [permissionGuard('employees.view')],
    loadComponent: () => import('./employee-list/employee-list.component').then(m => m.EmployeeListComponent),
  },
  {
    path: 'new',
    canActivate: [permissionGuard('employees.create')],
    loadComponent: () => import('./employee-form/employee-form.component').then(m => m.EmployeeFormComponent),
  },
  {
    path: ':id',
    canActivate: [permissionGuard('employees.view')],
    loadComponent: () => import('./employee-detail/employee-detail.component').then(m => m.EmployeeDetailComponent),
  },
  {
    path: ':id/edit',
    canActivate: [permissionGuard('employees.update')],
    loadComponent: () => import('./employee-form/employee-form.component').then(m => m.EmployeeFormComponent),
  },
];
