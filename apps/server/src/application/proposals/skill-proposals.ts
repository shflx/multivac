import { Type } from 'typebox';
import { SkillDraftSchema, type SkillPreview } from '@multivac/contracts';
import { defineProposalKind, ProposalExecutionError } from '../../modules/proposals/proposal.js';
import type { SkillService } from '../skill-service.js';
export function createSkillKind(service: () => SkillService) {
  return defineProposalKind<typeof SkillDraftSchema, SkillPreview>({
    kind: 'skill.register',
    payload: SkillDraftSchema,
    prepare(payload) {
      const preview = service().previewDraft(payload);
      return {
        title: `${payload.skillId ? '更新' : '登记'} Skill「${payload.displayName || preview.manifest.name}」`,
        preview,
      };
    },
    revalidate(_payload, preview) {
      return service().revalidatePreview(preview);
    },
    execute(_payload, preview) {
      try {
        const record = service().confirm(`skill-proposal:${preview.previewId}`, preview.previewId);
        return { summary: `已登记 Skill「${record.displayName}」，版本 ${record.version}。`, refs: [] };
      } catch (e) {
        throw new ProposalExecutionError((e as Error).message);
      }
    },
  });
}

const InstallPayload = Type.Object({ previewId: Type.String({ minLength: 1 }) }, { additionalProperties: false });
export function createInstallSkillKind(service: () => SkillService) {
  return defineProposalKind<typeof InstallPayload, SkillPreview>({
    kind: 'skill.install',
    payload: InstallPayload,
    prepare({ previewId }) {
      const preview = service().repository.preview(previewId);
      return {
        title: `${preview.input.skillId ? '更新' : '安装'} Skill「${preview.manifest.name}」`,
        preview,
        problem: service().installProblem(preview),
      };
    },
    revalidate(_payload, preview) { return service().installProblem(preview); },
    execute(_payload, preview) {
      try {
        const record = service().confirmInstall(preview);
        return { summary: `已${preview.input.skillId ? '更新' : '安装'} Skill「${record.name}」，版本 ${record.version}。`, refs: [] };
      } catch {
        throw new ProposalExecutionError('安装失败或无法核实登记结果，请检查 Skill 列表。');
      }
    },
  });
}
