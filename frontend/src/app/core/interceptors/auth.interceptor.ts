import { HttpInterceptorFn, HttpRequest, HttpHandlerFn, HttpErrorResponse } from '@angular/common/http';
import { inject } from '@angular/core';
import { catchError, switchMap, throwError } from 'rxjs';
import { AuthService } from '../services/auth.service';

export const authInterceptor: HttpInterceptorFn = (req: HttpRequest<unknown>, next: HttpHandlerFn) => {
  const authService = inject(AuthService);
  const token = authService.token;
  const isAuthRequest = /\/auth\/(login|refresh|logout)/.test(req.url);
  const isOwnerRequest = req.url.includes('/owner/');
  const hasAuthorization = req.headers.has('Authorization');

  const authReq = token && !isAuthRequest && !hasAuthorization
    ? req.clone({ setHeaders: { Authorization: `Bearer ${token}` } })
    : req;

  return next(authReq).pipe(
    catchError((error: HttpErrorResponse) => {
      if (error.status === 401 && isAuthRequest) {
        return throwError(() => error);
      }

      if (error.status === 401 && !isOwnerRequest) {
        return authService.refreshAccessToken().pipe(
          switchMap(() => {
            const newToken = authService.token;
            const retryReq = req.clone({ setHeaders: { Authorization: `Bearer ${newToken}` } });
            return next(retryReq);
          }),
          catchError((refreshErr) => {
            authService.logout();
            return throwError(() => refreshErr);
          })
        );
      }
      return throwError(() => error);
    })
  );
};
