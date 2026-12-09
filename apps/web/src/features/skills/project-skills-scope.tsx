import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import { Layers } from 'lucide-react';
import { newCommandId } from '../../data/command-id.js';
import { InfoTip } from '../../components/info-tip.js';
import { useOptionalWorkbenchEvents } from '../workbench/workbench-sync-provider.js';
import { skillApi, skillsStore } from './skills-store.js';
import './skills.css';

interface SkillVisibility {
  revision: number;
  hidden: boolean;
}

/** 项目详情中的 Skill 可见性开关：控制哪些已启用的 Skill 在本项目会话中可被发现。 */
export function ProjectSkillsScope({ projectId, active = true }: { projectId: string; active?: boolean }) {
  const titleId = useId();
  const state = useSyncExternalStore(skillsStore.subscribe, skillsStore.snapshot);
  const [visibility, setVisibility] = useState<Record<string, SkillVisibility>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const generation = useRef(0);

  const skills = state.records.filter((r) => r.enabled && (!r.projectId || r.projectId === projectId));
  const skillKey = skills.map((r) => `${r.skillId}:${r.revision}`).join(',');

  useEffect(() => {
    if (active) void skillsStore.refresh();
  }, [active, projectId]);

  useOptionalWorkbenchEvents((event) => {
    if (active && (event.type === 'skill.changed' || event.type === 'workbench.connected')) {
      void skillsStore.refresh();
    }
  });

  useEffect(() => {
    setVisibility({});
  }, [projectId]);

  useEffect(() => {
    if (!active || !skills.length) return;
    const read = ++generation.current;
    void Promise.all(
      skills.map(async (skill) => {
        const value = await skillApi<SkillVisibility>(
          `/preference?skillId=${encodeURIComponent(skill.skillId)}&projectId=${encodeURIComponent(projectId)}`,
        );
        return [skill.skillId, value] as const;
      }),
    )
      .then((entries) => {
        if (read === generation.current) {
          setVisibility(Object.fromEntries(entries));
          setError('');
        }
      })
      .catch((cause) => {
        if (read === generation.current) setError((cause as Error).message);
      });
  }, [active, projectId, skillKey]);

  async function toggle(skillId: string) {
    const current = visibility[skillId];
    if (!current || busyId) return;
    setBusyId(skillId);
    setError('');
    try {
      await skillApi('/preference', {
        commandId: newCommandId(),
        skillId,
        projectId,
        sessionId: null,
        revision: current.revision,
        hidden: !current.hidden,
      });
      await skillsStore.refresh();
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusyId(null);
    }
  }

  return (
    <section className="detail-section skills-section project-skills-scope" aria-labelledby={titleId}>
      <div className="section-title">
        <h3 id={titleId}>Skill</h3>
        <InfoTip label="Skill 说明">关闭后，本项目中的会话不再发现对应 Skill；不改变工具权限。</InfoTip>
      </div>
      {error && <p role="alert" className="form-error">{error}</p>}
      {skills.length ? (
        <ul className="skills-rows">
          {skills.map((skill) => {
            const value = visibility[skill.skillId];
            const labelId = `${titleId}-${skill.skillId}`;
            return (
              <li key={skill.skillId} className="skills-row">
                <Layers aria-hidden="true" />
                <span id={labelId}>{skill.displayName}</span>
                {(!value || value.hidden) && (
                  <small>{value ? '已隐藏' : <span className="loading-reveal">读取中…</span>}</small>
                )}
                <button
                  type="button"
                  role="switch"
                  className="preference-switch"
                  aria-labelledby={labelId}
                  aria-checked={value ? !value.hidden : false}
                  disabled={Boolean(busyId) || !value}
                  onClick={() => void toggle(skill.skillId)}
                >
                  <span aria-hidden="true" />
                </button>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="section-hint">{state.loaded ? '还没有已启用的 Skill。' : '正在读取 Skill…'}</p>
      )}
    </section>
  );
}
