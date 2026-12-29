import { createContext } from 'react';

export type Tab = 'multivac' | 'sessions' | 'tasks' | 'daily' | 'inbox';
export type Target =
  | { kind: 'work'; id: string }
  | { kind: 'task'; id: string }
  | { kind: 'artifact'; id: string; taskId: string }
  | { kind: 'run'; id: string; taskId: string }
  | { kind: 'inbox'; id: string }
  | { kind: 'daily'; id: string }
  | { kind: 'settings' };

export interface DeviceNav {
  open(target: Target): void;
  /** 切到已在底栏的栏目，并回到它的首页。 */
  showTab(tab: Tab): void;
  back(): void;
  writable: boolean;
}
export const DeviceNavContext = createContext<DeviceNav | null>(null);

export type DevicePageProps = { active: boolean; nav: DeviceNav };
export type ChatProps = DevicePageProps & { target: { kind: 'multivac' } | Extract<Target, { kind: 'work' | 'run' }> };
export type TaskPageProps = DevicePageProps & { target: Extract<Target, { kind: 'task' | 'artifact' }> | null };
export type LinkedPageProps = DevicePageProps & { selected: string | null };
export type TabsActivity = { multivac: boolean; sessions: boolean; tasks: boolean; inbox: number };
