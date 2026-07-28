import { CommonModule } from '@angular/common';
import { Component, inject, OnInit } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ButtonModule } from 'primeng/button';
import { CheckboxModule } from 'primeng/checkbox';
import { DialogModule } from 'primeng/dialog';
import { DropdownModule } from 'primeng/dropdown';
import { InputTextModule } from 'primeng/inputtext';
import { TableModule } from 'primeng/table';
import { TagModule } from 'primeng/tag';
import { ToastModule } from 'primeng/toast';
import { TooltipModule } from 'primeng/tooltip';
import { MessageService } from 'primeng/api';
import { SecurityRole, SecurityService } from '../../../shared/models/security.service';
import { HasPermissionDirective } from '../../../shared/directives/has-permission.directive';

@Component({
  selector: 'app-security-roles',
  standalone: true,
  imports: [CommonModule, FormsModule, TableModule, ButtonModule, DialogModule, InputTextModule, CheckboxModule, DropdownModule, TagModule, ToastModule, TooltipModule, HasPermissionDirective],
  providers: [MessageService],
  templateUrl: './security-roles.component.html',
  styleUrl: './security-roles.component.css',
})
export class SecurityRolesComponent implements OnInit {
  private svc = inject(SecurityService);
  private msg = inject(MessageService);

  roles: SecurityRole[] = [];
  availableUsers: any[] = [];
  loading = false;
  showDialog = false;
  showAssign = false;
  editing: SecurityRole | null = null;
  selectedRole: SecurityRole | null = null;
  selectedUserId = '';
  form = { code: '', name: '', description: '', isActive: true };

  ngOnInit() { this.load(); }

  load() {
    this.loading = true;
    this.svc.getRoles().subscribe({
      next: res => { this.roles = res.data; this.loading = false; },
      error: () => { this.loading = false; this.msg.add({severity:'error', summary:'Error', detail:'No se pudieron cargar los roles'}); },
    });
  }

  openNew() {
    this.editing = null;
    this.form = { code: '', name: '', description: '', isActive: true };
    this.showDialog = true;
  }

  openEdit(role: SecurityRole) {
    this.editing = role;
    this.form = { code: role.code, name: role.name, description: role.description || '', isActive: role.is_active };
    this.showDialog = true;
  }

  save() {
    const payload = {
      code: this.form.code.trim().toUpperCase(),
      name: this.form.name.trim(),
      description: this.form.description?.trim(),
      isActive: this.form.isActive,
    };
    const req = this.editing ? this.svc.updateRole(this.editing.id, payload) : this.svc.createRole(payload);
    req.subscribe({
      next: () => { this.showDialog = false; this.load(); this.msg.add({severity:'success', summary:'Listo', detail:'Rol guardado'}); },
      error: err => this.msg.add({severity:'error', summary:'Error', detail:err.error?.message || 'No se pudo guardar'}),
    });
  }

  deleteRole(role: SecurityRole) {
    if (!confirm(`Desactivar el rol "${role.name}"?`)) return;
    this.svc.deleteRole(role.id).subscribe({
      next: () => { this.load(); this.msg.add({severity:'success', summary:'Listo', detail:'Rol desactivado'}); },
      error: err => this.msg.add({severity:'error', summary:'Error', detail:err.error?.message || 'No se pudo desactivar'}),
    });
  }

  openAssign(role: SecurityRole) {
    this.selectedRole = role;
    this.selectedUserId = '';
    this.availableUsers = [];
    this.svc.getAvailableUsers(role.id).subscribe({
      next: res => { this.availableUsers = res.data; this.showAssign = true; },
      error: () => this.msg.add({severity:'error', summary:'Error', detail:'No se pudieron cargar usuarios'}),
    });
  }

  assignUser() {
    if (!this.selectedRole || !this.selectedUserId) return;
    this.svc.assignRole(this.selectedUserId, this.selectedRole.id).subscribe({
      next: () => { this.showAssign = false; this.load(); this.msg.add({severity:'success', summary:'Listo', detail:'Usuario asignado'}); },
      error: err => this.msg.add({severity:'error', summary:'Error', detail:err.error?.message || 'No se pudo asignar'}),
    });
  }
}
