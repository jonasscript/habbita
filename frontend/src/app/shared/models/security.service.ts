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

export interface LoginSecuritySettings {
  maxFailedAttempts: number;
  windowMinutes: number;
  lockoutMinutes: number;
  retentionDays: number;
  updatedBy?: string | null;
  updatedAt?: string | null;
}

export interface LoginAttempt {
  id: string;
  scope: 'admin' | 'owner';
  emailNormalized: string;
  ipAddress: string;
  userAgent?: string | null;
  success: boolean;
  reason?: string | null;
  requestId?: string | null;
  createdAt: string;
}

export interface LoginAttemptsResponse {
  attempts: LoginAttempt[];
  total: number;
}

export interface LoginLockout {
  id: string;
  scope: 'admin' | 'owner';
  emailNormalized: string;
  ipAddress: string;
  lockedUntil: string;
  retryAfterSeconds: number;
  reason?: string | null;
  createdAt: string;
  updatedAt: string;
}

export type ApiRateLimitRule = 'general' | 'auth' | 'sensitive' | 'upload' | 'manual';

export interface ApiRateLimitSettings {
  enabled: boolean;
  windowMinutes: number;
  generalMax: number;
  authMax: number;
  sensitiveMax: number;
  uploadMax: number;
  blockMinutes: number;
  retentionDays: number;
  updatedBy?: string | null;
  updatedAt?: string | null;
}

export interface ApiRateLimitEvent {
  id: string;
  ipAddress: string;
  rule: ApiRateLimitRule;
  method?: string | null;
  path?: string | null;
  requestCount?: number | null;
  limitValue?: number | null;
  windowSeconds?: number | null;
  retryAfterSeconds?: number | null;
  userAgent?: string | null;
  requestId?: string | null;
  reason?: string | null;
  createdAt: string;
}

export interface ApiRateLimitEventsResponse {
  events: ApiRateLimitEvent[];
  total: number;
}

export interface ApiRateLimitBlock {
  id: string;
  ipAddress: string;
  rule: ApiRateLimitRule;
  blockedUntil: string;
  retryAfterSeconds: number;
  reason?: string | null;
  requestCount?: number | null;
  limitValue?: number | null;
  path?: string | null;
  method?: string | null;
  userAgent?: string | null;
  requestId?: string | null;
  createdAt: string;
  updatedAt: string;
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

  getLoginSecuritySettings(): Observable<ApiResponse<LoginSecuritySettings>> {
    return this.http.get<ApiResponse<LoginSecuritySettings>>(`${this.api}/login-security/settings`);
  }

  updateLoginSecuritySettings(data: LoginSecuritySettings): Observable<ApiResponse<LoginSecuritySettings>> {
    return this.http.put<ApiResponse<LoginSecuritySettings>>(`${this.api}/login-security/settings`, data);
  }

  resetLoginSecuritySettings(): Observable<ApiResponse<LoginSecuritySettings>> {
    return this.http.post<ApiResponse<LoginSecuritySettings>>(`${this.api}/login-security/settings/reset`, {});
  }

  getLoginAttempts(filters: {
    scope?: 'admin' | 'owner' | '';
    email?: string;
    ip?: string;
    success?: 'all' | 'true' | 'false';
    dateFrom?: string;
    dateTo?: string;
    limit?: number;
    offset?: number;
  } = {}): Observable<ApiResponse<LoginAttemptsResponse>> {
    return this.http.get<ApiResponse<LoginAttemptsResponse>>(`${this.api}/login-security/attempts`, { params: this.cleanParams(filters) });
  }

  getLoginAttempt(id: string): Observable<ApiResponse<LoginAttempt>> {
    return this.http.get<ApiResponse<LoginAttempt>>(`${this.api}/login-security/attempts/${id}`);
  }

  deleteLoginAttempt(id: string): Observable<ApiResponse<{ id: string }>> {
    return this.http.delete<ApiResponse<{ id: string }>>(`${this.api}/login-security/attempts/${id}`);
  }

  getLoginLockouts(filters: {
    scope?: 'admin' | 'owner' | '';
    email?: string;
    ip?: string;
    activeOnly?: 'true' | 'false';
  } = {}): Observable<ApiResponse<LoginLockout[]>> {
    return this.http.get<ApiResponse<LoginLockout[]>>(`${this.api}/login-security/lockouts`, { params: this.cleanParams(filters) });
  }

  resetLoginLockout(id: string): Observable<ApiResponse<LoginLockout>> {
    return this.http.delete<ApiResponse<LoginLockout>>(`${this.api}/login-security/lockouts/${id}`);
  }

  getApiRateLimitSettings(): Observable<ApiResponse<ApiRateLimitSettings>> {
    return this.http.get<ApiResponse<ApiRateLimitSettings>>(`${this.api}/api-rate-limits/settings`);
  }

  updateApiRateLimitSettings(data: ApiRateLimitSettings): Observable<ApiResponse<ApiRateLimitSettings>> {
    return this.http.put<ApiResponse<ApiRateLimitSettings>>(`${this.api}/api-rate-limits/settings`, data);
  }

  resetApiRateLimitSettings(): Observable<ApiResponse<ApiRateLimitSettings>> {
    return this.http.post<ApiResponse<ApiRateLimitSettings>>(`${this.api}/api-rate-limits/settings/reset`, {});
  }

  getApiRateLimitEvents(filters: {
    rule?: ApiRateLimitRule | '';
    ip?: string;
    path?: string;
    dateFrom?: string;
    dateTo?: string;
    limit?: number;
    offset?: number;
  } = {}): Observable<ApiResponse<ApiRateLimitEventsResponse>> {
    return this.http.get<ApiResponse<ApiRateLimitEventsResponse>>(`${this.api}/api-rate-limits/events`, { params: this.cleanParams(filters) });
  }

  getApiRateLimitEvent(id: string): Observable<ApiResponse<ApiRateLimitEvent>> {
    return this.http.get<ApiResponse<ApiRateLimitEvent>>(`${this.api}/api-rate-limits/events/${id}`);
  }

  deleteApiRateLimitEvent(id: string): Observable<ApiResponse<{ id: string }>> {
    return this.http.delete<ApiResponse<{ id: string }>>(`${this.api}/api-rate-limits/events/${id}`);
  }

  getApiRateLimitBlocks(filters: {
    rule?: ApiRateLimitRule | '';
    ip?: string;
    activeOnly?: 'true' | 'false';
  } = {}): Observable<ApiResponse<ApiRateLimitBlock[]>> {
    return this.http.get<ApiResponse<ApiRateLimitBlock[]>>(`${this.api}/api-rate-limits/blocks`, { params: this.cleanParams(filters) });
  }

  createApiRateLimitBlock(data: {
    ipAddress: string;
    rule: ApiRateLimitRule;
    blockMinutes: number;
    reason: string;
  }): Observable<ApiResponse<ApiRateLimitBlock>> {
    return this.http.post<ApiResponse<ApiRateLimitBlock>>(`${this.api}/api-rate-limits/blocks`, data);
  }

  resetApiRateLimitBlock(id: string): Observable<ApiResponse<ApiRateLimitBlock>> {
    return this.http.delete<ApiResponse<ApiRateLimitBlock>>(`${this.api}/api-rate-limits/blocks/${id}`);
  }

  private cleanParams(params: Record<string, any>): Record<string, string> {
    return Object.entries(params).reduce((acc, [key, value]) => {
      if (value === undefined || value === null || value === '' || value === 'all') return acc;
      acc[key] = String(value);
      return acc;
    }, {} as Record<string, string>);
  }
}
