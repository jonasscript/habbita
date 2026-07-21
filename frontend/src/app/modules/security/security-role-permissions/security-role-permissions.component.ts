import { CommonModule } from '@angular/common';
import { Component, inject, OnInit } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ButtonModule } from 'primeng/button';
import { CheckboxModule } from 'primeng/checkbox';
import { TagModule } from 'primeng/tag';
import { ToastModule } from 'primeng/toast';
import { MessageService } from 'primeng/api';
import { SecurityPermission, SecurityRole, SecurityService } from '../../../shared/models/security.service';

@Component({
  selector: 'app-security-role-permissions',
  standalone: true,
  imports: [CommonModule, FormsModule, ButtonModule, CheckboxModule, TagModule, ToastModule],
  providers: [MessageService],
  templateUrl: './security-role-permissions.component.html',
  styleUrl: './security-role-permissions.component.css',
})
export class SecurityRolePermissionsComponent implements OnInit {
  private svc = inject(SecurityService);
  private msg = inject(MessageService);

  roles: SecurityRole[] = [];
  permissions: SecurityPermission[] = [];
  selectedRole: SecurityRole | null = null;
  selected = new Set<string>();
  saving = false;

  ngOnInit() {
    this.svc.getRoles().subscribe(r => this.roles = r.data);
    this.svc.getPermissions().subscribe(r => this.permissions = r.data);
  }

  get grouped() {
    return this.permissions.reduce<Record<string, SecurityPermission[]>>((acc, permission) => {
      const key = permission.component_name || 'Sin componente';
      acc[key] ||= [];
      acc[key].push(permission);
      return acc;
    }, {});
  }

  get groupedKeys() {
    return Object.keys(this.grouped).sort();
  }

  selectRole(role: SecurityRole) {
    this.selectedRole = role;
    this.selected.clear();
    this.svc.getRolePermissions(role.id).subscribe({
      next: r => r.data.forEach(permission => this.selected.add(permission.id)),
      error: err => this.msg.add({severity:'error', summary:'Error', detail:err.error?.message || 'No se pudo cargar'}),
    });
  }

  isSelected(id: string) { return this.selected.has(id); }

  toggle(id: string) {
    this.selected.has(id) ? this.selected.delete(id) : this.selected.add(id);
  }

  toggleGroup(group: string) {
    const ids = this.grouped[group].map(p => p.id);
    const allSelected = ids.every(id => this.selected.has(id));
    ids.forEach(id => allSelected ? this.selected.delete(id) : this.selected.add(id));
  }

  save() {
    if (!this.selectedRole) return;
    this.saving = true;
    this.svc.updateRolePermissions(this.selectedRole.id, [...this.selected]).subscribe({
      next: () => { this.saving = false; this.msg.add({severity:'success', summary:'Listo', detail:'Permisos actualizados'}); },
      error: err => { this.saving = false; this.msg.add({severity:'error', summary:'Error', detail:err.error?.message || 'No se pudo guardar'}); },
    });
  }
}
