import { Injectable, inject } from '@angular/core';
import { HttpClient, HttpHeaders } from '@angular/common/http';
import { Router } from '@angular/router';
import { BehaviorSubject, Observable, map, tap } from 'rxjs';
import { environment } from '../../../environments/environment';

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
  private readonly API = `${environment.apiUrl}/owner`;
  private ownerSubject = new BehaviorSubject<OwnerProfile | null>(this.loadOwner());
  private dashboardSubject = new BehaviorSubject<OwnerDashboard | null>(null);
  owner$ = this.ownerSubject.asObservable();
  dashboard$ = this.dashboardSubject.asObservable();

  private loadOwner(): OwnerProfile | null {
    const stored = localStorage.getItem('owner_portal_user');
    return stored ? JSON.parse(stored) : null;
  }

  get token(): string | null { return localStorage.getItem('owner_portal_token'); }
  get accessToken(): string | null { return this.token || localStorage.getItem('rrhh_token'); }
  get refreshToken(): string | null { return localStorage.getItem('owner_portal_refresh'); }
  get owner(): OwnerProfile | null { return this.ownerSubject.value; }
  get isLoggedIn(): boolean { return !!this.accessToken; }

  private authHeaders(): HttpHeaders {
    return new HttpHeaders({ Authorization: `Bearer ${this.accessToken}` });
  }

  login(email: string, password: string): Observable<OwnerProfile> {
    return this.http.post<any>(`${this.API}/auth/login`, { email, password }).pipe(
      map(res => res.data),
      tap(data => {
        localStorage.setItem('owner_portal_token', data.token);
        localStorage.setItem('owner_portal_refresh', data.refreshToken);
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
    return this.http.get<any>(url, { headers: this.authHeaders() }).pipe(map(res => res.data));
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
    return this.http.post<any>(`${this.API}/payments/${paymentId}/proof${query}`, formData, { headers: this.authHeaders() })
      .pipe(
        map(res => res.data),
        tap(dashboard => this.setDashboard(dashboard)),
      );
  }

  changePassword(currentPassword: string, newPassword: string): Observable<void> {
    return this.http.patch<any>(`${this.API}/auth/change-password`, { currentPassword, newPassword }, { headers: this.authHeaders() })
      .pipe(map(() => undefined));
  }

  logout(): void {
    if (this.token) {
      localStorage.removeItem('owner_portal_token');
      localStorage.removeItem('owner_portal_refresh');
      localStorage.removeItem('owner_portal_user');
      this.ownerSubject.next(null);
      this.dashboardSubject.next(null);
      this.router.navigate(['/portal/login']);
      return;
    }
    localStorage.removeItem('rrhh_token');
    localStorage.removeItem('rrhh_refresh');
    localStorage.removeItem('rrhh_user');
    this.ownerSubject.next(null);
    this.dashboardSubject.next(null);
    this.router.navigate(['/auth/login']);
  }
}
