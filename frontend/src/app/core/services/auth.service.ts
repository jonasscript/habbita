import { Injectable } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { BehaviorSubject, Observable, tap } from 'rxjs';
import { Router } from '@angular/router';
import { environment } from '../../../environments/environment';
import { AuthResponse, LoginRequest, UserRole } from '../../shared/models/models';

@Injectable({ providedIn: 'root' })
export class AuthService {
  private readonly API = environment.apiUrl;
  private currentUserSubject = new BehaviorSubject<AuthResponse['user'] | null>(this.loadUser());

  currentUser$ = this.currentUserSubject.asObservable();

  constructor(private http: HttpClient, private router: Router) {}

  private loadUser(): AuthResponse['user'] | null {
    const stored = localStorage.getItem('rrhh_user');
    return stored ? JSON.parse(stored) : null;
  }

  get currentUser() { return this.currentUserSubject.value; }
  get token(): string | null { return localStorage.getItem('rrhh_token'); }
  get refreshToken(): string | null { return localStorage.getItem('rrhh_refresh'); }
  get isLoggedIn(): boolean { return !!this.token; }
  get role(): UserRole | null {
    const role = this.currentUser?.role as any;
    return (typeof role === 'string' ? role : role?.code) ?? this.currentUser?.roleCode ?? null;
  }
  get isSystemAdmin(): boolean { return !!this.currentUser?.isSystemAdmin || this.role === 'ADMIN'; }
  get permissions(): string[] { return this.currentUser?.permissions || []; }
  get defaultRoute(): string {
    const menu = this.currentUser?.menu || [];
    if (this.hasPermission('dashboard.view') && this.hasNavigationPath(menu, '/dashboard')) {
      return '/dashboard';
    }
    return this.firstNavigationPath(menu) || '/auth/login';
  }

  hasRole(...roles: UserRole[]): boolean {
    const normalized = roles.map(role => role === 'HR' ? 'ADMINISTRADOR' : role);
    return !!this.role && normalized.includes(this.role);
  }

  hasPermission(permission: string): boolean {
    return this.isSystemAdmin || this.permissions.includes(permission);
  }

  login(credentials: LoginRequest): Observable<any> {
    return this.http.post<any>(`${this.API}/auth/login`, credentials).pipe(
      tap((res) => {
        localStorage.setItem('rrhh_token', res.data.token);
        localStorage.setItem('rrhh_refresh', res.data.refreshToken);
        localStorage.setItem('rrhh_user', JSON.stringify(res.data.user));
        this.currentUserSubject.next(res.data.user);
      })
    );
  }

  refreshAccessToken(): Observable<any> {
    return this.http.post<any>(`${this.API}/auth/refresh`, { refreshToken: this.refreshToken }).pipe(
      tap((res) => {
        localStorage.setItem('rrhh_token', res.data.token);
        localStorage.setItem('rrhh_refresh', res.data.refreshToken);
        if (res.data.user) {
          localStorage.setItem('rrhh_user', JSON.stringify(res.data.user));
          this.currentUserSubject.next(res.data.user);
        }
      })
    );
  }

  refreshProfile(): Observable<any> {
    return this.http.get<any>(`${this.API}/auth/me`).pipe(
      tap((res) => {
        localStorage.setItem('rrhh_user', JSON.stringify(res.data));
        this.currentUserSubject.next(res.data);
      })
    );
  }

  logout(): void {
    localStorage.removeItem('rrhh_token');
    localStorage.removeItem('rrhh_refresh');
    localStorage.removeItem('rrhh_user');
    this.currentUserSubject.next(null);
    this.router.navigate(['/auth/login']);
  }

  private firstNavigationPath(menu: NonNullable<AuthResponse['user']['menu']>): string | null {
    for (const item of menu) {
      if (item.is_active && item.is_navigation && item.path) return item.path;
      const childPath = this.firstNavigationPath(item.children || []);
      if (childPath) return childPath;
    }
    return null;
  }

  private hasNavigationPath(menu: NonNullable<AuthResponse['user']['menu']>, path: string): boolean {
    return menu.some(item =>
      item.is_active && item.is_navigation && item.path === path
        ? true
        : this.hasNavigationPath(item.children || [], path)
    );
  }
}
