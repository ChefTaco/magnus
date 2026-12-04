// ─── Auth and Audit ───

export type AuditAction =
  | 'embermend.dispatch'
  | 'embermend.owner_settlement'
  | 'terminal.session.open'
  | 'terminal.session.close'
  | 'terminal.session.refuse'
  | 'terminal.host-key.approve'
  | 'terminal.host-key.remove'
  | 'cindertrace.response_claimed'
  | 'node.register'
  | 'node.credential.bind'
  | 'node.credential.bind_refused'
  | 'node.credential.rotate'
  | 'node.credential.revoke'
  | 'node.credential.reset'
  | 'node.credential.identity_mismatch'
  | 'node.credential.legacy_use'
  | 'node.credential.evidence_refused'
  | 'node.credential.binding_pending'
  | 'node.credential.binding_approve'
  | 'node.credential.binding_reject'
  | 'node.enrollment_token.issue'
  | 'node-auth.server-key.stage'
  | 'node-auth.server-key.promote'
  | 'node-auth.server-key.retire'
  | 'cron.scheduler-source.reconcile_request'
  | 'cron.scheduler-source.reconcile_approve'
  | 'cron.scheduler-source.reconcile_reject'
  | 'node.update'
  | 'node.repair_address'
  | 'node.decommission'
  | 'node.deploy'
  | 'node.upgrade'
  | 'node.system_updates.enable'
  | 'node.system_updates.enable_failed'
  | 'command.dispatch'
  | 'command.dispatch_refused'
  | 'command.cancel'
  | 'command.resource_reconcile'
  | 'resource.enrollment.begin'
  | 'resource.enrollment.refresh'
  | 'resource.enrollment.api-attest'
  | 'resource.enrollment.scheduler-boundary-attest'
  | 'resource.enrollment.complete'
  | 'resource.terminal.claim'
  | 'resource.terminal.complete'
  | 'resource.enrollment.ardent-scope.activate'
  | 'resource.admission.close'
  | 'resource.admission.release'
  | 'resource.participant.reconcile'
  | 'resource.participant.historical-reconcile'
  | 'resource.shared.reserve'
  | 'resource.shared.start'
  | 'resource.shared.unknown'
  | 'resource.shared.settle'
  | 'resource.shared.reconcile'
  | 'command.approve'
  | 'command.quick_exec'
  | 'command.ai_exec'
  | 'assistant.tool_approval'
  | 'assistant.heartbeat_prompt.update'
  | 'assistant.heartbeat_prompt.reset'
  | 'assistant.settings.update'
  | 'assistant.model_profiles.update'
  | 'ai_schedule.create'
  | 'ai_schedule.update'
  | 'ai_schedule.delete'
  | 'ai_schedule.run'
  | 'cron.create'
  | 'cron.update'
  | 'cron.delete'
  | 'file.update'
  | 'file.read'
  | 'skill.create'
  | 'skill.push'
  | 'skill.install.receipt'
  | 'skill.pull'
  | 'skill.update'
  | 'skill.delete'
  | 'skill.file.update'
  | 'agent.update'
  | 'agent.upgrade'
  | 'agent.upgrade_reverted'
  | 'agent.upgrade_run.started'
  | 'agent.upgrade_run.finished'
  | 'agent.upgrade_run.stopped'
  | 'agent.upgrade_run.stop_requested'
  | 'agent.upgrade.node_refused'
  | 'agent.upgrade.node_failed'
  | 'agent.upgrade.node_confirmed'
  | 'agent.upgrade.node_reverted'
  | 'agent.install_ownership_taken'
  | 'agent.fence.advanced'
  | 'agent.lease.recovered'
  | 'application.canary'
  | 'storage.investigate'
  | 'node.profile'
  | 'maintenance.create'
  | 'maintenance.cancel'
  | 'incident.lesson.publish'
  | 'incident.lesson.supersede'
  | 'remediation.approve'
  | 'rollout.create'
  | 'rollout.cancel'
  | 'rollout.pause'
  | 'rollout.resume'
  | 'rollout.abort'
  | 'user.login'
  | 'user.login_throttled'
  | 'user.create'
  | 'user.update'
  | 'role.create'
  | 'role.update'
  | 'role.delete'
  | 'role.assign'
  | 'role.unassign'
  | 'role.apply'
  | 'role.remove'
  | 'library.file.create'
  | 'library.file.update'
  | 'library.file.delete'
  | 'library.category.create'
  | 'library.category.update'
  | 'library.category.delete'
  | 'library.file.move'
  | 'library.deploy'
  | 'skill.registry.sync'
  | 'skill.registry.publish'
  | 'skill.registry.tag'
  | 'skill.registry.delete'
  | 'notification.read'
  | 'notification.read_all'
  | 'node.migrate'
  | 'control_node.update'
  | 'control_node.deploy'
  | 'control_node.restart'
  | 'credentials.rotate'
  | 'log.retention'
  | 'audit.retention'
  | 'history.retention'
  | 'batch.deploy'
  | 'batch.upgrade'
  | 'drift.scan'
  | 'notification.preferences_update'
  | 'runbook.generate'
  | 'node.provision_user'
  | 'node.change_password'
  | 'hermes.detect'
  | 'hermes.registry.enroll'
  | 'hermes.registry.capture'
  | 'hermes.registry.capture_refused'
  | 'hermes.registry.capture_approve'
  | 'hermes.registry.capture_reject'
  | 'hermes.registry.publish'
  | 'hermes.registry.target'
  | 'hermes.deploy'
  | 'hermes.sync'
  | 'hermes.configure'
  | 'hermes.config.update'
  | 'hermes.update'
  | 'hermes.uninstall'
  | 'hermes.profile.create'
  | 'hermes.profile.update'
  | 'hermes.profile.delete'
  | 'hermes.profile.describe'
  | 'hermes.gateway.action'
  | 'hermes.dashboard.action'
  | 'hermes.api_server.enable'
  | 'hermes.api_server.disable'
  | 'hermes.api_server.rotate_key'
  | 'hermes.openclaw.dry_run'
  | 'hermes.openclaw.apply'
  | 'codex.update'
  | 'release.coding.request'
  | 'release.coding.dispatch'
  | 'release.coding.cancel'
  | 'release.coding.propose'
  | 'release.coding.review'
  | 'release.coding.resume-publication'
  | 'ardent.agent.deploy'
  | 'ardent.agent.definition-install'
  | 'ardent.agent.definition-export'
  | 'ardent.agent.definition-validate'
  | 'ardent.agent.resume'
  | 'ardent.agent.step'
  | 'ardent.agent.complete'
  | 'ardent.agent.model-credential'
  | 'ardent.hivemem.adopt'
  | 'ardent.hivemem.enable'
  | 'ardent.hivemem.recover'
  | 'ardent.hivemem.renew'
  | 'ardent.hivemem.untrack'
  | `ardent.${'command-reconcile' | 'profile-create' | 'session-open' | 'config-validate' | 'config-save' | 'peer-validate' | 'peer-save' | 'identity-save' | 'identity-restore' | 'provider-test' | 'channel-test' | 'peer-test' | 'memory-search' | 'task-submit' | 'task-cancel' | 'mission-submit' | 'task-pause' | 'task-resume' | 'preview-submit' | 'development-note' | 'skill-set' | 'service-start' | 'service-stop' | 'service-restart' | 'package-install' | 'context-stage' | 'context-adopt' | 'context-rollback' | 'skill-install' | 'task-recovery' | 'artifact-import' | 'peer-credential-reload' | 'management-credential-rotate' | 'lucent-mode' | 'lucent-rollback' | 'lucent-review' | 'lucent-challenge' | 'lucent-strategy' | 'lucent-feedback'}`
  | 'codex.auth.logout'
  | 'codex.auth.expired_logout'
  | 'codex.auth.device_start'
  | 'codex.auth.device_cancel'
  | 'orchestra.skill_assignment.create'
  | 'orchestra.skill_assignment.update'
  | 'orchestra.skill_assignment.delete'
  | 'orchestra.toolset_policy.upsert'
  | 'orchestra.toolset_policy.update'
  | 'orchestra.toolset_policy.delete'
  | 'orchestra.role.create'
  | 'orchestra.role.update'
  | 'orchestra.role.delete'
  | 'orchestra.role.apply'
  | 'orchestra.provider_config.upsert'
  | 'orchestra.credential_pool.create'
  | 'orchestra.credential_pool.update'
  | 'orchestra.credential_pool.delete'
  | 'orchestra.credential_pool.attach'
  | 'orchestra.credential_pool.detach'
  | 'orchestra.mcp_server.create'
  | 'orchestra.mcp_server.update'
  | 'orchestra.mcp_server.delete'
  | 'orchestra.mcp_server.attach'
  | 'orchestra.mcp_server.detach'
  | 'orchestra.messaging_binding.create'
  | 'orchestra.messaging_binding.update'
  | 'orchestra.messaging_binding.delete'
  | 'orchestra.cron_job.create'
  | 'orchestra.cron_job.update'
  | 'orchestra.cron_job.delete'
  | 'orchestra.plugin.install'
  | 'orchestra.plugin.remove'
  | 'orchestra.hook.create'
  | 'orchestra.hook.update'
  | 'orchestra.hook.delete'
  | 'orchestra.job.cancel'
  | 'orchestra.provider_config.test'
  | 'orchestra.skill_catalog.install'
  | 'orchestra.skill_catalog.quarantine'
  | 'orchestra.skill_bundle.apply'
  | 'security_fusion.evidence.preserve'
  | 'security_fusion.action.approve'
  | 'security_fusion.collector.revoke'
  | 'webhook.create'
  | 'webhook.update'
  | 'webhook.delete'
  | 'webhook.test'
  | 'webhook.redeliver'
  | 'webhook.dispatch'
  | 'remediation.rule.create'
  | 'remediation.rule.update'
  | 'remediation.rule.delete'
  | 'remediation.trigger'
  | 'anomaly.resolve'
  | 'anomaly.resolve_node'
  | 'anomaly.purge'
  | 'alert.rule.create'
  | 'alert.rule.update'
  | 'alert.rule.delete'
  | 'node.tags.bulk';

export interface AuditEvent {
  id: string;
  action: AuditAction;
  actorId: string;
  actorType: 'user' | 'agent' | 'system';
  targetType: string;
  targetId: string;
  details: Record<string, unknown>;
  ipAddress: string | null;
  timestamp: string;
}

export type UserRole = 'ADMIN' | 'OPERATOR' | 'VIEWER';
export type SecurityPermission = 'security-fusion:read' | 'security-fusion:evidence:read';

export interface User {
  id: string;
  email: string;
  name: string;
  role: UserRole;
  active: boolean;
  lastLoginAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface AuthTokenPayload {
  userId: string;
  email: string;
  role: UserRole;
  iat: number;
  exp: number;
  /** Oathweave only: an ADMIN link and magnus:terminal. Says what the console may offer; the fleet gateway decides. */
  terminal?: boolean;
  /**
   * Set only for a linked Oathweave service identity (link role ARDENT_SERVICE).
   * Its `role` is VIEWER, and authentication confines it to the Ardent bridge routes.
   *
   * `person` is set only when the service presented a token for that person obtained by Oathweave
   * token exchange: Oathweave signed both the person and the acting client, and the person was
   * mapped through their own link like any signed-in person. The caller stays the service (its
   * routes, its VIEWER role); the Ardent bridge reads `person.role` where an action needs a person.
   */
  service?: {
    kind: 'ardent'; issuer: string; clientId: string;
    person?: { subject: string; localUserId: string; role: UserRole };
  };
  /**
   * Local HS256 sessions only: the password stamp the token was issued for
   * (`passwordSessionStamp`). A password change ends every session that carries an older one.
   */
  sessionStamp?: string;
}

/** Hono env type providing typed Variables across all routes and middleware. */
export type AppVariables = { Variables: { user?: AuthTokenPayload; requestId?: string; traceId?: string; spanId?: string } };
