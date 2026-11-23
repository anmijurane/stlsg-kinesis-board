import { getUserName } from "@/lib/user-profile";
import { DashboardHeader } from "@/components/dashboard-header";

export default async function SummaryLayout({ children }: { children: React.ReactNode }) {
  const userName = await getUserName();
  return (
    <div className="dashboard-shell">
      <DashboardHeader activeTab="metrics" userName={userName} />
      <main id="dashboard-content" className="dashboard-workspace">
        <div className="dashboard-content">{children}</div>
      </main>
    </div>
  );
}
