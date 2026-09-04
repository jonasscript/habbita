import { Injectable } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { BehaviorSubject, Observable, firstValueFrom, tap } from 'rxjs';
import { Router } from '@angular/router';
import { environment } from '../../../environments/environment';
import { AuthResponse, LoginRequest, UserRole } from '../../shared/models/models';

@Injectable({ providedIn: 'root' })
export class AuthService {
  private readonly API = environment.apiUrl;
  private accessToken: string | null = null;
  private currentUserSubject = new BehaviorSubject<AuthResponse['user'] | null>(this.loadUser());

  currentUser$ = this.currentUserSubject.asObservable();

  constructor(private http: HttpClient, private router: Router) {}

  private loadUser(): AuthResponse['user'] | null {
    const stored = localStorage.getItem('rrhh_user');
    return stored ? JSON.parse(stored) : null;
  }

  get currentUser() { return this.currentUserSubject.value; }
  get token(): string | null { return this.accessToken; }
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
    return this.http.post<any>(`${this.API}/auth/login`, credentials, { withCredentials: true }).pipe(
      tap((res) => {
        this.accessToken = res.data.token;
        localStorage.setItem('rrhh_user', JSON.stringify(res.data.user));
        this.currentUserSubject.next(res.data.user);
      })
    );
  }

  refreshAccessToken(): Observable<any> {
    return this.http.post<any>(`${this.API}/auth/refresh`, {}, { withCredentials: true }).pipe(
      tap((res) => {
        this.accessToken = res.data.token;
        if (res.data.user) {
          localStorage.setItem('rrhh_user', JSON.stringify(res.data.user));
          this.currentUserSubject.next(res.data.user);
        }
      })
    );
  }

  async restoreSession(): Promise<void> {
    if (this.accessToken) return;
    try {
      await firstValueFrom(this.refreshAccessToken());
    } catch {
      this.clearLocalSession();
    }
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
    this.http.post(`${this.API}/auth/logout`, {}, { withCredentials: true }).subscribe({
      next: () => this.finishLogout(),
      error: () => this.finishLogout(),
    });
  }

  private finishLogout(): void {
    this.clearLocalSession();
    this.router.navigate(['/auth/login']);
  }

  private clearLocalSession(): void {
    this.accessToken = null;
    localStorage.removeItem('rrhh_token');
    localStorage.removeItem('rrhh_refresh');
    localStorage.removeItem('rrhh_user');
    this.currentUserSubject.next(null);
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
