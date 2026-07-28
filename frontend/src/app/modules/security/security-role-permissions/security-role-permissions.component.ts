import { CommonModule } from '@angular/common';
import { Component, inject, OnInit } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ButtonModule } from 'primeng/button';
import { CheckboxModule } from 'primeng/checkbox';
import { InputTextModule } from 'primeng/inputtext';
import { TagModule } from 'primeng/tag';
import { ToastModule } from 'primeng/toast';
import { MessageService } from 'primeng/api';
import { AuthService } from '../../../core/services/auth.service';
import { SecurityPermission, SecurityRole, SecurityService } from '../../../shared/models/security.service';
import { HasPermissionDirective } from '../../../shared/directives/has-permission.directive';

@Component({
  selector: 'app-security-role-permissions',
  standalone: true,
  imports: [CommonModule, FormsModule, ButtonModule, CheckboxModule, InputTextModule, TagModule, ToastModule, HasPermissionDirective],
  providers: [MessageService],
  templateUrl: './security-role-permissions.component.html',
  styleUrl: './security-role-permissions.component.css',
})
export class SecurityRolePermissionsComponent implements OnInit {
  private svc = inject(SecurityService);
  private msg = inject(MessageService);
  private auth = inject(AuthService);

  roles: SecurityRole[] = [];
  permissions: SecurityPermission[] = [];
  selectedRole: SecurityRole | null = null;
  selected = new Set<string>();
  originalSelected = new Set<string>();
  roleSearch = '';
  permissionSearch = '';
  permissionFilter: 'ALL' | 'SELECTED' | 'UNSELECTED' = 'ALL';
  loadingRoles = false;
  loadingPermissions = false;
  loadingRolePermissions = false;
  saving = false;

  ngOnInit() {
    this.loadingRoles = true;
    this.loadingPermissions = true;
    this.svc.getRoles().subscribe({
      next: r => {
        this.roles = r.data;
        this.loadingRoles = false;
      },
      error: () => {
        this.loadingRoles = false;
        this.msg.add({severity:'error', summary:'Error', detail:'No se pudieron cargar los roles'});
      },
    });
    this.svc.getPermissions().subscribe({
      next: r => {
        this.permissions = r.data;
        this.loadingPermissions = false;
      },
      error: () => {
        this.loadingPermissions = false;
        this.msg.add({severity:'error', summary:'Error', detail:'No se pudieron cargar los permisos'});
      },
    });
  }

  get grouped() {
    return this.filteredPermissions.reduce<Record<string, SecurityPermission[]>>((acc, permission) => {
      const key = permission.component_name || 'Sin componente';
      acc[key] ||= [];
      acc[key].push(permission);
      return acc;
    }, {});
  }

  get groupedKeys() {
    return Object.keys(this.grouped).sort();
  }

  get filteredRoles(): SecurityRole[] {
    const term = this.normalize(this.roleSearch);
    if (!term) return this.roles;
    return this.roles.filter(role =>
      this.normalize(`${role.name} ${role.code} ${role.description || ''}`).includes(term),
    );
  }

  get filteredPermissions(): SecurityPermission[] {
    const term = this.normalize(this.permissionSearch);
    return this.permissions.filter(permission => {
      const selected = this.isSelected(permission.id);
      if (this.permissionFilter === 'SELECTED' && !selected) return false;
      if (this.permissionFilter === 'UNSELECTED' && selected) return false;
      if (!term) return true;
      return this.normalize([
        permission.key,
        permission.name,
        permission.description,
        permission.component_name,
        permission.component_code,
        permission.action_name,
        permission.action_code,
      ].filter(Boolean).join(' ')).includes(term);
    });
  }

  get selectedCount(): number {
    return this.selected.size;
  }

  get totalPermissions(): number {
    return this.permissions.length;
  }

  get filteredSelectedCount(): number {
    return this.filteredPermissions.filter(permission => this.isSelected(permission.id)).length;
  }

  get hasChanges(): boolean {
    if (this.selected.size !== this.originalSelected.size) return true;
    for (const id of this.selected) {
      if (!this.originalSelected.has(id)) return true;
    }
    return false;
  }

  get canEditAssignments(): boolean {
    return this.auth.hasPermission('role_permissions.update');
  }

  selectRole(role: SecurityRole) {
    this.selectedRole = role;
    this.selected.clear();
    this.originalSelected.clear();
    this.loadingRolePermissions = true;
    this.svc.getRolePermissions(role.id).subscribe({
      next: r => {
        r.data.forEach(permission => this.selected.add(permission.id));
        this.originalSelected = new Set(this.selected);
        this.loadingRolePermissions = false;
      },
      error: err => {
        this.loadingRolePermissions = false;
        this.msg.add({severity:'error', summary:'Error', detail:err.error?.message || 'No se pudo cargar'});
      },
    });
  }

  isSelected(id: string) { return this.selected.has(id); }

  toggle(id: string) {
    if (!this.canEditAssignments || this.selectedRole?.code === 'ADMIN') return;
    this.selected.has(id) ? this.selected.delete(id) : this.selected.add(id);
  }

  toggleGroup(group: string) {
    if (!this.canEditAssignments || this.selectedRole?.code === 'ADMIN') return;
    const ids = this.grouped[group].map(p => p.id);
    const allSelected = ids.every(id => this.selected.has(id));
    ids.forEach(id => allSelected ? this.selected.delete(id) : this.selected.add(id));
  }

  selectGroup(group: string) {
    if (!this.canEditAssignments || this.selectedRole?.code === 'ADMIN') return;
    this.grouped[group].forEach(permission => this.selected.add(permission.id));
  }

  clearGroup(group: string) {
    if (!this.canEditAssignments || this.selectedRole?.code === 'ADMIN') return;
    this.grouped[group].forEach(permission => this.selected.delete(permission.id));
  }

  selectFiltered() {
    if (!this.canEditAssignments || this.selectedRole?.code === 'ADMIN') return;
    this.filteredPermissions.forEach(permission => this.selected.add(permission.id));
  }

  clearFiltered() {
    if (!this.canEditAssignments || this.selectedRole?.code === 'ADMIN') return;
    this.filteredPermissions.forEach(permission => this.selected.delete(permission.id));
  }

  groupSelectedCount(group: string): number {
    return this.grouped[group].filter(permission => this.isSelected(permission.id)).length;
  }

  setPermissionFilter(filter: 'ALL' | 'SELECTED' | 'UNSELECTED') {
    this.permissionFilter = filter;
  }

  save() {
    if (!this.selectedRole || !this.canEditAssignments) return;
    this.saving = true;
    this.svc.updateRolePermissions(this.selectedRole.id, [...this.selected]).subscribe({
      next: () => {
        this.saving = false;
        this.originalSelected = new Set(this.selected);
        this.selectedRole = { ...this.selectedRole!, permission_count: this.selected.size };
        this.roles = this.roles.map(role => role.id === this.selectedRole?.id ? this.selectedRole! : role);
        this.auth.refreshProfile().subscribe();
        this.msg.add({severity:'success', summary:'Listo', detail:'Permisos actualizados'});
      },
      error: err => { this.saving = false; this.msg.add({severity:'error', summary:'Error', detail:err.error?.message || 'No se pudo guardar'}); },
    });
  }

  private normalize(value: string): string {
    return value.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
  }
}
