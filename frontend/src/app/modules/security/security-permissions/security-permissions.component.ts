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
import { MessageService } from 'primeng/api';
import { PermissionAction, PermissionComponent, SecurityPermission, SecurityService } from '../../../shared/models/security.service';
import { HasPermissionDirective } from '../../../shared/directives/has-permission.directive';

@Component({
  selector: 'app-security-permissions',
  standalone: true,
  imports: [CommonModule, FormsModule, TableModule, ButtonModule, DialogModule, DropdownModule, InputTextModule, CheckboxModule, TagModule, ToastModule, HasPermissionDirective],
  providers: [MessageService],
  templateUrl: './security-permissions.component.html',
  styleUrl: './security-permissions.component.css',
})
export class SecurityPermissionsComponent implements OnInit {
  private svc = inject(SecurityService);
  private msg = inject(MessageService);

  permissions: SecurityPermission[] = [];
  components: PermissionComponent[] = [];
  actions: PermissionAction[] = [];
  loading = false;
  showDialog = false;
  showComponentDialog = false;
  showActionDialog = false;
  editing: SecurityPermission | null = null;
  form = { key: '', name: '', description: '', componentId: '', actionId: '', isActive: true };
  catalog = { code: '', name: '', description: '' };

  ngOnInit() { this.loadAll(); }

  loadAll() {
    this.loading = true;
    this.svc.getPermissions().subscribe({ next: r => { this.permissions = r.data; this.loading = false; }, error: () => this.loading = false });
    this.svc.getComponents().subscribe(r => this.components = r.data);
    this.svc.getActions().subscribe(r => this.actions = r.data);
  }

  openNew() {
    this.editing = null;
    this.form = { key: '', name: '', description: '', componentId: '', actionId: '', isActive: true };
    this.showDialog = true;
  }

  openEdit(permission: SecurityPermission) {
    this.editing = permission;
    this.form = {
      key: permission.key,
      name: permission.name,
      description: permission.description || '',
      componentId: permission.component_id,
      actionId: permission.action_id,
      isActive: permission.is_active,
    };
    this.showDialog = true;
  }

  save() {
    const payload = {
      key: this.form.key.trim() || undefined,
      name: this.form.name.trim(),
      description: this.form.description.trim(),
      componentId: this.form.componentId,
      actionId: this.form.actionId,
      isActive: this.form.isActive,
    };
    const req = this.editing ? this.svc.updatePermission(this.editing.id, payload) : this.svc.createPermission(payload);
    req.subscribe({
      next: () => { this.showDialog = false; this.loadAll(); this.msg.add({severity:'success', summary:'Listo', detail:'Permiso guardado'}); },
      error: err => this.msg.add({severity:'error', summary:'Error', detail:err.error?.message || 'No se pudo guardar'}),
    });
  }

  deletePermission(permission: SecurityPermission) {
    if (!confirm(`Desactivar el permiso "${permission.key}"?`)) return;
    this.svc.deletePermission(permission.id).subscribe({
      next: () => { this.loadAll(); this.msg.add({severity:'success', summary:'Listo', detail:'Permiso desactivado'}); },
      error: err => this.msg.add({severity:'error', summary:'Error', detail:err.error?.message || 'No se pudo desactivar'}),
    });
  }

  openComponent() { this.catalog = { code: '', name: '', description: '' }; this.showComponentDialog = true; }
  openAction() { this.catalog = { code: '', name: '', description: '' }; this.showActionDialog = true; }

  saveComponent() {
    this.svc.createComponent(this.catalog).subscribe({
      next: () => { this.showComponentDialog = false; this.loadAll(); },
      error: err => this.msg.add({severity:'error', summary:'Error', detail:err.error?.message || 'No se pudo crear'}),
    });
  }

  saveAction() {
    this.svc.createAction(this.catalog).subscribe({
      next: () => { this.showActionDialog = false; this.loadAll(); },
      error: err => this.msg.add({severity:'error', summary:'Error', detail:err.error?.message || 'No se pudo crear'}),
    });
  }
}
