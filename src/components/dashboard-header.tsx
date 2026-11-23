"use client";

import Image from "next/image";
import Link from "next/link";
import { ChartNoAxesCombined, Layers3, LogOut, PanelLeftClose, CogIcon, UserRoundCogIcon } from "lucide-react";
import { useState } from "react";
import { logout } from "@/app/auth/logout";

interface DashboardHeaderProps {
  activeTab: "metrics" | "sessions" | "config-user" | "config-general";
  userName?: string;
}

const destinations = [
  { id: "metrics", href: "/resumen", label: "Resumen", icon: ChartNoAxesCombined },
  { id: "sessions", href: "/sesiones", label: "Sesiones", icon: Layers3 },
] as const;

const configurations = [
  // { id: "config-general", href: "/settigs", label: "Generales", icon: CogIcon },
  // { id: "config-user", href: "/enterprise-settings", label: "Usuario", icon: UserRoundCogIcon },
] as const;

export function DashboardHeader({ activeTab, userName = "Usuario" }: DashboardHeaderProps) {
  const [collapsed, setCollapsed] = useState(false);
  const initials = userName.split(/\s+/).filter(Boolean).slice(0, 2).map((part) => Array.from(part)[0]).join("").toLocaleUpperCase("es-MX");

  return (
    <aside className={`dashboard-navigation ${collapsed ? "is-collapsed" : ""}`} aria-label="Menú principal">
      <a href="#dashboard-content" className="skip-link">Saltar al contenido</a>
      <div className="sidebar-brand-row">
        <Link href="/resumen" className="dashboard-brand" aria-label="Sitelseg Kinesis · Resumen">
          <Image src="/logo_only.png" alt="" width={56} height={56} priority className="sidebar-logo" />
          <div className="sidebar-brand-copy">
            <p className="sidebar-brand-name">SITELSEG</p>
            <p className="sidebar-brand-product">Kinesis</p>
          </div>
        </Link>
        <button type="button" className="sidebar-toggle" aria-expanded={!collapsed} aria-controls="sidebar-routes" aria-label={collapsed ? "Expandir menú" : "Colapsar menú"} title={collapsed ? "Expandir menú" : "Colapsar menú"} onClick={() => setCollapsed(!collapsed)}>
          <PanelLeftClose size={17} strokeWidth={1.9} aria-hidden="true" />
        </button>
      </div>

      <p className="sidebar-section-label">Análisis</p>
      <nav id="sidebar-routes" aria-label="Navegación del dashboard">
        {destinations.map(({ id, href, label, icon: Icon }) => (
          <Link key={id} href={href} aria-label={label} title={collapsed ? label : undefined} aria-current={activeTab === id ? "page" : undefined}>
            <Icon size={20} strokeWidth={1.8} aria-hidden="true" />
            <span className="sidebar-route-label">{label}</span>
            {activeTab === id && <span className="sidebar-active-dot" aria-hidden="true" />}
          </Link>
        ))}
      </nav>

      <hr className="border-t border-deep my-4" />

      <p className="sidebar-section-label">Configuraciónes</p>
      <p className="sidebar-section-label text-sm">(Próximamente)</p>
      {/* <nav id="sidebar-routes" aria-label="Navegación del dashboard">
        {configurations.map(({ id, href, label, icon: Icon }) => (
          <Link key={id} href={href} aria-label={label} title={collapsed ? label : undefined} aria-current={activeTab === id ? "page" : undefined}>
            <Icon size={20} strokeWidth={1.8} aria-hidden="true" />
            <span className="sidebar-route-label">{label}</span>
            {activeTab === id && <span className="sidebar-active-dot" aria-hidden="true" />}
          </Link>
        ))}
      </nav> */}

      <div className="sidebar-footer sidebar-profile">
        <div className="sidebar-profile-summary" title={userName}>
          <span className="sidebar-avatar" aria-hidden="true">{initials}</span>
          <div className="sidebar-profile-copy">
            <p className="text-[10px] uppercase tracking-wider text-slate-400">Mi perfil</p>
            <p className="sidebar-profile-name">{userName}</p>
          </div>
        </div>
        <form action={logout}>
          <button type="submit" className="sidebar-footer-link w-full" aria-label="Cerrar sesión" title={collapsed ? "Cerrar sesión" : undefined}>
            <LogOut size={18} aria-hidden="true" /><span className="sidebar-logout-label">Cerrar sesión</span>
          </button>
        </form>
      </div>
    </aside>
  );
}
