import { Injectable } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable } from 'rxjs';
import { environment } from '../../../environments/environment';
import { ApiResponse, AppMenuOption } from './models';

export interface SecurityRole {
  id: string;
  code: string;
  name: string;
  description?: string | null;
  is_system: boolean;
  is_active: boolean;
  user_count?: number;
  permission_count?: number;
  menu_count?: number;
}

export interface PermissionComponent {
  id: string;
  code: string;
  name: string;
  description?: string | null;
  is_active: boolean;
}

export interface PermissionAction {
  id: string;
  code: string;
  name: string;
  description?: string | null;
  is_active: boolean;
}

export interface SecurityPermission {
  id: string;
  key: string;
  name: string;
  description?: string | null;
  component_id: string;
  action_id: string;
  component_code?: string;
  component_name?: string;
  action_code?: string;
  action_name?: string;
  is_active: boolean;
  assigned_roles?: Array<{ role_id: string; role_code: string; role_name: string }>;
}

@Injectable({ providedIn: 'root' })
export class SecurityService {
  private readonly api = environment.apiUrl;

  constructor(private http: HttpClient) {}

  getMyMenu(): Observable<ApiResponse<AppMenuOption[]>> {
    return this.http.get<ApiResponse<AppMenuOption[]>>(`${this.api}/menu/me`);
  }

  getRoles(): Observable<ApiResponse<SecurityRole[]>> {
    return this.http.get<ApiResponse<SecurityRole[]>>(`${this.api}/roles`);
  }

  createRole(data: Partial<SecurityRole>) {
    return this.http.post<ApiResponse<SecurityRole>>(`${this.api}/roles`, data);
  }

  updateRole(id: string, data: Partial<SecurityRole>) {
    return this.http.put<ApiResponse<SecurityRole>>(`${this.api}/roles/${id}`, data);
  }

  deleteRole(id: string) {
    return this.http.delete<ApiResponse<SecurityRole>>(`${this.api}/roles/${id}`);
  }

  assignRole(userId: string, roleId: string) {
    return this.http.post<ApiResponse<any>>(`${this.api}/roles/assign`, { userId, roleId });
  }

  getAvailableUsers(roleId: string): Observable<ApiResponse<any[]>> {
    return this.http.get<ApiResponse<any[]>>(`${this.api}/roles/${roleId}/available-users`);
  }

  getPermissions(): Observable<ApiResponse<SecurityPermission[]>> {
    return this.http.get<ApiResponse<SecurityPermission[]>>(`${this.api}/permissions`);
  }

  createPermission(data: any) {
    return this.http.post<ApiResponse<SecurityPermission>>(`${this.api}/permissions`, data);
  }

  updatePermission(id: string, data: any) {
    return this.http.put<ApiResponse<SecurityPermission>>(`${this.api}/permissions/${id}`, data);
  }

  deletePermission(id: string) {
    return this.http.delete<ApiResponse<SecurityPermission>>(`${this.api}/permissions/${id}`);
  }

  getComponents(): Observable<ApiResponse<PermissionComponent[]>> {
    return this.http.get<ApiResponse<PermissionComponent[]>>(`${this.api}/permission-components`);
  }

  createComponent(data: Partial<PermissionComponent>) {
    return this.http.post<ApiResponse<PermissionComponent>>(`${this.api}/permission-components`, data);
  }

  deleteComponent(id: string) {
    return this.http.delete<ApiResponse<PermissionComponent>>(`${this.api}/permission-components/${id}`);
  }

  getActions(): Observable<ApiResponse<PermissionAction[]>> {
    return this.http.get<ApiResponse<PermissionAction[]>>(`${this.api}/permission-actions`);
  }

  createAction(data: Partial<PermissionAction>) {
    return this.http.post<ApiResponse<PermissionAction>>(`${this.api}/permission-actions`, data);
  }

  deleteAction(id: string) {
    return this.http.delete<ApiResponse<PermissionAction>>(`${this.api}/permission-actions/${id}`);
  }

  getRolePermissions(roleId: string): Observable<ApiResponse<SecurityPermission[]>> {
    return this.http.get<ApiResponse<SecurityPermission[]>>(`${this.api}/roles/${roleId}/permissions`);
  }

  updateRolePermissions(roleId: string, ids: string[]) {
    return this.http.put<ApiResponse<string[]>>(`${this.api}/roles/${roleId}/permissions`, { ids });
  }

  getMenuOptions(): Observable<ApiResponse<AppMenuOption[]>> {
    return this.http.get<ApiResponse<AppMenuOption[]>>(`${this.api}/menu-options`);
  }

  createMenuOption(data: any) {
    return this.http.post<ApiResponse<AppMenuOption>>(`${this.api}/menu-options`, data);
  }

  updateMenuOption(id: string, data: any) {
    return this.http.put<ApiResponse<AppMenuOption>>(`${this.api}/menu-options/${id}`, data);
  }

  deleteMenuOption(id: string) {
    return this.http.delete<ApiResponse<AppMenuOption>>(`${this.api}/menu-options/${id}`);
  }

  getRoleMenu(roleId: string): Observable<ApiResponse<AppMenuOption[]>> {
    return this.http.get<ApiResponse<AppMenuOption[]>>(`${this.api}/roles/${roleId}/menu-options`);
  }

  updateRoleMenu(roleId: string, ids: string[]) {
    return this.http.put<ApiResponse<string[]>>(`${this.api}/roles/${roleId}/menu-options`, { ids });
  }
}
