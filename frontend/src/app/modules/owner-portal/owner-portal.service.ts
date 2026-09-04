import { Injectable, inject } from '@angular/core';
import { HttpClient, HttpErrorResponse, HttpHeaders } from '@angular/common/http';
import { Router } from '@angular/router';
import { BehaviorSubject, Observable, catchError, map, switchMap, tap, throwError } from 'rxjs';
import { environment } from '../../../environments/environment';
import { AuthService } from '../../core/services/auth.service';

export interface OwnerProfile {
  ownerId: string;
  fullName: string;
  email: string;
  phone?: string;
  unitNumber: string;
  participationPct: number;
  moraAmount: number;
  loginEmail: string;
  condoName: string;
  unitLabel: string;
  unitLabelShort: string;
}

export interface OwnerPayment {
  id: string;
  periodId: string;
  month: number;
  year: number;
  periodType?: 'REGULAR' | 'EXTRAORDINARY';
  periodConcept?: string;
  status: 'PENDING' | 'PARTIAL' | 'PAID' | 'OVERDUE';
  aliquotAmount: number;
  extrasTotal: number;
  totalDue: number;
  amountPaid: number;
  pendingAmount: number;
  proofUrl?: string;
  proofUploadedAt?: string;
}

export interface OwnerDashboard {
  owner: OwnerProfile;
  owners: OwnerProfile[];
  selectedOwnerId: string;
  currentPayment: OwnerPayment | null;
  moraDebts: Array<{ paymentId: string | null; month?: number | null; year?: number | null; periodType?: 'REGULAR' | 'EXTRAORDINARY'; periodConcept?: string; pendingAmount: number }>;
  payments: OwnerPayment[];
  trafficLight: { color: 'green' | 'yellow' | 'red' | 'gray'; label: string };
}

@Injectable({ providedIn: 'root' })
export class OwnerPortalService {
  private http = inject(HttpClient);
  private router = inject(Router);
  private auth = inject(AuthService);
  private readonly API = `${environment.apiUrl}/owner`;
  private ownerAccessToken: string | null = null;
  private ownerSubject = new BehaviorSubject<OwnerProfile | null>(this.loadOwner());
  private dashboardSubject = new BehaviorSubject<OwnerDashboard | null>(null);
  owner$ = this.ownerSubject.asObservable();
  dashboard$ = this.dashboardSubject.asObservable();

  private loadOwner(): OwnerProfile | null {
    const stored = localStorage.getItem('owner_portal_user');
    return stored ? JSON.parse(stored) : null;
  }

  get token(): string | null { return this.ownerAccessToken; }
  get accessToken(): string | null { return this.ownerAccessToken || this.auth.token; }
  get owner(): OwnerProfile | null { return this.ownerSubject.value; }
  get isLoggedIn(): boolean { return !!this.accessToken; }

  private authHeaders(): HttpHeaders {
    const accessToken = this.accessToken || '';
    return new HttpHeaders(accessToken ? { Authorization: `Bearer ${accessToken}` } : {});
  }

  private withSession<T>(request: () => Observable<T>): Observable<T> {
    const run = () => request();
    const refresh = this.accessToken
      ? run()
      : this.refreshAccessToken().pipe(switchMap(run));

    return refresh.pipe(
      catchError((err: HttpErrorResponse) => {
        if (err.status !== 401) return throwError(() => err);
        const refreshRequest = this.ownerAccessToken
          ? this.refreshAccessToken()
          : this.auth.refreshAccessToken();
        return refreshRequest.pipe(
          switchMap(run),
          catchError((refreshErr) => {
            this.clearOwnerSession();
            return throwError(() => refreshErr);
          }),
        );
      }),
    );
  }

  login(email: string, password: string): Observable<OwnerProfile> {
    return this.http.post<any>(`${this.API}/auth/login`, { email, password }, { withCredentials: true }).pipe(
      map(res => res.data),
      tap(data => {
        this.ownerAccessToken = data.token;
        localStorage.removeItem('owner_portal_token');
        localStorage.removeItem('owner_portal_refresh');
        localStorage.setItem('owner_portal_user', JSON.stringify(data.owner));
        this.ownerSubject.next(data.owner);
      }),
      map(data => data.owner),
    );
  }

  refreshAccessToken(): Observable<OwnerProfile> {
    return this.http.post<any>(`${this.API}/auth/refresh`, {}, { withCredentials: true }).pipe(
      map(res => res.data),
      tap(data => {
        this.ownerAccessToken = data.token;
        localStorage.removeItem('owner_portal_token');
        localStorage.removeItem('owner_portal_refresh');
        localStorage.setItem('owner_portal_user', JSON.stringify(data.owner));
        this.ownerSubject.next(data.owner);
      }),
      map(data => data.owner),
    );
  }

  forgotPassword(email: string): Observable<void> {
    return this.http.post<any>(`${this.API}/auth/forgot-password`, { email }).pipe(map(() => undefined));
  }

  dashboard(ownerId?: string): Observable<OwnerDashboard> {
    const url = ownerId ? `${this.API}/dashboard?ownerId=${encodeURIComponent(ownerId)}` : `${this.API}/dashboard`;
    return this.withSession(() => this.http.get<any>(url, { headers: this.authHeaders() }).pipe(map(res => res.data)));
  }

  loadDashboard(ownerId?: string): Observable<OwnerDashboard> {
    return this.dashboard(ownerId).pipe(tap(dashboard => this.setDashboard(dashboard)));
  }

  setDashboard(dashboard: OwnerDashboard): void {
    this.dashboardSubject.next(dashboard);
    this.ownerSubject.next(dashboard.owner);
  }

  uploadProof(paymentId: string, payload: { amount: number; paymentDate: string; notes?: string; ownerId?: string }, file: File): Observable<OwnerDashboard> {
    const formData = new FormData();
    formData.append('file', file);
    formData.append('amount', String(payload.amount));
    formData.append('paymentDate', payload.paymentDate);
    if (payload.notes) formData.append('notes', payload.notes);
    const query = payload.ownerId ? `?ownerId=${encodeURIComponent(payload.ownerId)}` : '';
    return this.withSession(() => this.http.post<any>(`${this.API}/payments/${paymentId}/proof${query}`, formData, { headers: this.authHeaders() }))
      .pipe(
        map(res => res.data),
        tap(dashboard => this.setDashboard(dashboard)),
      );
  }

  changePassword(currentPassword: string, newPassword: string): Observable<void> {
    return this.withSession(() => this.http.patch<any>(`${this.API}/auth/change-password`, { currentPassword, newPassword }, { headers: this.authHeaders() }))
      .pipe(map(() => undefined));
  }

  logout(): void {
    if (this.ownerAccessToken || this.router.url.startsWith('/portal')) {
      this.http.post(`${this.API}/auth/logout`, {}, { withCredentials: true }).subscribe({
        next: () => this.finishOwnerLogout(),
        error: () => this.finishOwnerLogout(),
      });
      return;
    }
    this.auth.logout();
  }

  private finishOwnerLogout(): void {
    this.clearOwnerSession();
    this.router.navigate(['/portal/login']);
  }

  private clearOwnerSession(): void {
    this.ownerAccessToken = null;
    localStorage.removeItem('owner_portal_token');
    localStorage.removeItem('owner_portal_refresh');
    localStorage.removeItem('owner_portal_user');
    this.ownerSubject.next(null);
    this.dashboardSubject.next(null);
  }
}
