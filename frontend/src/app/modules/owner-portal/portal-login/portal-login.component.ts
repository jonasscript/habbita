import { Component, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';
import { Router } from '@angular/router';
import { ButtonModule } from 'primeng/button';
import { InputTextModule } from 'primeng/inputtext';
import { ToastModule } from 'primeng/toast';
import { MessageService } from 'primeng/api';
import { OwnerPortalService } from '../owner-portal.service';

@Component({
  selector: 'app-portal-login',
  standalone: true,
  imports: [CommonModule, ReactiveFormsModule, ButtonModule, InputTextModule, ToastModule],
  providers: [MessageService],
  templateUrl: './portal-login.component.html',
  styleUrl: './portal-login.component.css',
})
export class PortalLoginComponent {
  private fb = inject(FormBuilder);
  private portal = inject(OwnerPortalService);
  private router = inject(Router);
  private msg = inject(MessageService);
  loading = false;
  recovering = false;

  form = this.fb.group({
    email: ['', [Validators.required, Validators.email]],
    password: ['', Validators.required],
  });

  login() {
    if (this.form.invalid) return;
    this.loading = true;
    this.portal.login(this.form.value.email!, this.form.value.password!).subscribe({
      next: () => {
        this.loading = false;
        this.router.navigate(['/portal']);
      },
      error: (err) => {
        this.loading = false;
        this.msg.add({ severity: 'error', summary: 'No se pudo ingresar', detail: err.error?.message || 'Revisa tus credenciales' });
      },
    });
  }

  forgotPassword() {
    const email = this.form.value.email;
    if (!email || this.form.controls.email.invalid) {
      this.msg.add({ severity: 'warn', summary: 'Correo requerido', detail: 'Ingresa tu correo para recuperar la clave.' });
      return;
    }
    this.recovering = true;
    this.portal.forgotPassword(email).subscribe({
      next: () => {
        this.recovering = false;
        this.msg.add({ severity: 'success', summary: 'Solicitud recibida', detail: 'Si el correo está registrado, recibirás una clave temporal.' });
      },
      error: (err) => {
        this.recovering = false;
        this.msg.add({ severity: 'error', summary: 'No se pudo procesar', detail: err.error?.message || 'Intenta nuevamente' });
      },
    });
  }
}
