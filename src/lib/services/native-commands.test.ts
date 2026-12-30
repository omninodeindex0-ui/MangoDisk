import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ApplicationService } from './application-service';
import { CleanupService } from './cleanup-service';
import { DuplicateFileService } from './duplicate-file-service';
import { LargeFileService } from './large-file-service';
import { StartupService } from './startup-service';
import { SystemMaintenanceService } from './system-maintenance-service';

const { invoke, listen } = vi.hoisted(() => ({ invoke: vi.fn(), listen: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@tauri-apps/api/event', () => ({ listen }));

const scope = { mode: 'selectedVolumes' as const, volumeMountPoints: ['/volume'] };
const plan = {
  schemaVersion: 1,
  batchId: 'batch',
  batchHash: 'hash',
  createdAtMs: 1,
  catalogRevision: 'rev',
  plans: [],
  expectedBytes: 0,
};

beforeEach(() => {
  vi.resetAllMocks();
});

describe('native progress subscriptions', () => {
  const operations = [
    {
      event: 'cleanup-scan-progress',
      run: (handler: () => void) => CleanupService.scanWithProgress(scope, handler),
      args: ['scan_cleanup_candidates', { scanScope: scope }],
    },
    {
      event: 'cleanup-execution-progress',
      run: (handler: () => void) => CleanupService.executeWithProgress(['cache'], [], true, scope, 'op', handler),
      args: [
        'execute_cleanup',
        {
          request: { ruleIds: ['cache'], sourceSelections: [], dryRun: true },
          scanScope: scope,
          deepCleanupOperationId: 'op',
        },
      ],
    },
    {
      event: 'application-uninstall-execution-progress',
      run: (handler: () => void) => ApplicationService.executeUninstallBatchWithProgress(plan, true, 'review', handler),
      args: ['execute_application_uninstall_batch', { plan, dryRun: true, authorizationPrompt: 'review' }],
    },
  ];

  it.each(operations)('subscribes before $event and releases after success', async ({ event, run, args }) => {
    const release = vi.fn();
    const handler = vi.fn();
    const payload = { completed: 1 };
    const result = { total: 2 };
    listen.mockResolvedValue(release);
    invoke.mockImplementation(async () => {
      expect(release).not.toHaveBeenCalled();
      listen.mock.calls[0][1]({ payload });
      return result;
    });
    await expect(run(handler)).resolves.toBe(result);
    expect(listen).toHaveBeenCalledExactlyOnceWith(event, expect.any(Function));
    expect(invoke).toHaveBeenCalledExactlyOnceWith(...args);
    expect(handler).toHaveBeenCalledExactlyOnceWith(payload);
    expect(release).toHaveBeenCalledOnce();
  });

  it.each(operations)('propagates failure and releases $event', async ({ run }) => {
    const release = vi.fn();
    const error = new Error('cancelled');
    listen.mockResolvedValue(release);
    invoke.mockRejectedValue(error);
    await expect(run(vi.fn())).rejects.toBe(error);
    expect(release).toHaveBeenCalledOnce();
  });

  it.each(operations)('does not start without $event', async ({ run }) => {
    listen.mockRejectedValue(new Error('unavailable'));
    await expect(run(vi.fn())).rejects.toThrow('unavailable');
    expect(invoke).not.toHaveBeenCalled();
  });
});

describe('native command boundaries', () => {
  it('keeps application selections tied to the reviewed catalog', async () => {
    const selections = [{ applicationId: 'app', componentIds: ['cache'] }];
    await ApplicationService.recordUninstallDetailsOpened('app', 'rev');
    await ApplicationService.closeUninstallApplications(['app'], 'graceful', 'rev');
    await ApplicationService.prepareUninstallBatch(selections, 'rev');
    expect(invoke.mock.calls).toEqual([
      ['log_application_uninstall_details', { applicationId: 'app', catalogRevision: 'rev' }],
      [
        'close_application_uninstall_applications',
        { request: { applicationIds: ['app'], mode: 'graceful' }, catalogRevision: 'rev' },
      ],
      ['prepare_application_uninstall_batch', { selections, catalogRevision: 'rev' }],
    ]);
  });

  it('keeps leftover previews separate from record removal', async () => {
    await ApplicationService.scanLeftovers();
    await ApplicationService.deleteLeftoversPermanently([], true, 'op');
    await ApplicationService.removeRecord('app');
    expect(invoke.mock.calls).toEqual([
      ['scan_application_leftovers'],
      ['execute_application_leftovers', { reviewedItems: [], dryRun: true, deepCleanupOperationId: 'op' }],
      ['remove_application_record', { applicationId: 'app' }],
    ]);
  });

  it('routes cancellation to the matching operation only', async () => {
    await ApplicationService.cancelUninstallCatalogScan();
    await ApplicationService.cancelUninstallExecution();
    await ApplicationService.cancelLeftoverDeletion();
    await CleanupService.cancelScan();
    await CleanupService.cancelExecution();
    await SystemMaintenanceService.cancelScan();
    await SystemMaintenanceService.cancelExecution('job');
    await StartupService.cancelCatalogScan();
    await StartupService.cancelChange();
    await DuplicateFileService.cancel();
    await LargeFileService.cancel();
    expect(invoke.mock.calls).toEqual([
      ['cancel_application_uninstall_catalog_scan'],
      ['cancel_application_uninstall_execution'],
      ['cancel_application_leftovers'],
      ['cancel_cleanup_scan'],
      ['cancel_cleanup_execution'],
      ['cancel_system_maintenance_scan'],
      ['cancel_system_maintenance_execution', { executionId: 'job' }],
      ['cancel_startup_catalog_scan'],
      ['cancel_startup_change'],
      ['cancel_duplicate_files'],
      ['cancel_large_files'],
    ]);
  });

  it('normalizes blank roots and preserves exclusions and scan ids', async () => {
    await LargeFileService.find('  ', 1024, 'quick', ['/skip']);
    await LargeFileService.filter(7, 4096);
    await DuplicateFileService.find(['/volume'], 2048);
    await DuplicateFileService.page(8, 10, 5);
    expect(invoke.mock.calls).toEqual([
      ['find_large_files', { path: null, minimumBytes: 1024, scanMode: 'quick', excludedPaths: ['/skip'] }],
      ['filter_large_files', { scanId: 7, minimumBytes: 4096 }],
      ['find_duplicate_files', { roots: ['/volume'], minimumBytes: 2048 }],
      ['get_duplicate_file_groups', { scanId: 8, offset: 10, limit: 5 }],
    ]);
  });

  it('uses the prepared startup plan and passes the authorization prompt unchanged', async () => {
    const selection = { scanId: 'scan', itemIds: ['item'], desiredState: 'disabled' as const };
    invoke.mockResolvedValueOnce({ planId: 'prepared' });
    const prepared = await StartupService.prepareChange(selection);
    await StartupService.executeChange(prepared.planId, 'confirm');
    expect(invoke.mock.calls).toEqual([
      ['prepare_startup_change', { selection }],
      ['execute_startup_change', { planId: 'prepared', authorizationPrompt: 'confirm' }],
    ]);
  });

  it('passes the maintenance scan and task together and queries runtime separately', async () => {
    const request = { scanId: 'scan', taskId: 'task', authorizationPrompt: 'review' };
    await SystemMaintenanceService.execute(request);
    await SystemMaintenanceService.runtime();
    expect(invoke.mock.calls).toEqual([
      ['execute_system_maintenance', { request }],
      ['get_system_maintenance_runtime'],
    ]);
  });
});
