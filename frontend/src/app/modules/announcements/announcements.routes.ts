import { Routes } from '@angular/router';
import { permissionGuard } from '../../core/guards/auth.guard';

export const ANNOUNCEMENT_ROUTES: Routes = [
  {
    path: '',
    canActivate: [permissionGuard('announcements.view')],
    loadComponent: () => import('./announcement-list/announcement-list.component').then(m => m.AnnouncementListComponent),
  },
  {
    path: 'new',
    canActivate: [permissionGuard('announcements.create')],
    loadComponent: () => import('./announcement-form/announcement-form.component').then(m => m.AnnouncementFormComponent),
  },
];
