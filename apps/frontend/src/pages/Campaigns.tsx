import React, { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Megaphone, Plus, Calendar, CheckCircle2, Clock, Trash2, RotateCw, BarChart3, Eye, Repeat, PauseCircle, ShieldAlert } from 'lucide-react';
import { apiClient } from '../services/api.client';
import { CreateCampaignModal } from '../components/campaigns/CreateCampaignModal';
import { CampaignAnalyticsModal } from '../components/campaigns/CampaignAnalyticsModal';
import { confirmAction } from '../components/ui/ConfirmDialog';

export const Campaigns: React.FC = () => {
  const [isCreateOpen, setIsCreateOpen] = useState(false);
  const [relaunchFromCampaign, setRelaunchFromCampaign] = useState<any>(null);
  const [selectedAnalyticsId, setSelectedAnalyticsId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [pausingId, setPausingId] = useState<string | null>(null);
  const queryClient = useQueryClient();

  // Shows why sending is blocked when a safety guard paused the account.
  const { data: org } = useQuery({
    queryKey: ['organization'],
    queryFn: async () => (await apiClient.get('/organization')).data.data,
    refetchInterval: 30000,
  });
  const pauseActive =
    org?.messagingPausedAt && (!org.messagingPausedUntil || new Date(org.messagingPausedUntil) > new Date());

  const handlePauseCampaign = async (id: string, name: string, e: React.MouseEvent) => {
    e.stopPropagation();
    try {
      setPausingId(id);
      await apiClient.post(`/campaigns/${id}/pause`);
      toast.success(`Campaign "${name}" paused`, { description: 'Unsent messages stay queued — click Resume to continue.' });
      await queryClient.invalidateQueries({ queryKey: ['campaigns'] });
    } catch (err: any) {
      toast.error('Failed to pause campaign', { description: err?.response?.data?.error?.message || err.message });
    } finally {
      setPausingId(null);
    }
  };

  const { data: campaigns, isLoading } = useQuery({
    queryKey: ['campaigns'],
    queryFn: async () => {
      const res = await apiClient.get('/campaigns');
      return res.data.data;
    },
    refetchInterval: 3000,
  });

  const handleRetryCampaign = async (id: string, name: string, e: React.MouseEvent) => {
    e.stopPropagation();
    try {
      setRetryingId(id);
      const res = await apiClient.post(`/campaigns/${id}/retry`);
      toast.success(res.data.data?.message || `Campaign "${name}" resumed!`, { description: 'Re-queued messages for dispatch.' });
      await queryClient.invalidateQueries({ queryKey: ['campaigns'] });
    } catch (err: any) {
      toast.error('Failed to retry campaign', { description: err?.response?.data?.error?.message || err.message });
    } finally {
      setRetryingId(null);
    }
  };

  const handleDeleteCampaign = async (id: string, name: string, e: React.MouseEvent) => {
    e.stopPropagation();
    const ok = await confirmAction({
      title: `Delete campaign "${name}"?`,
      message: 'This action cannot be undone.',
      danger: true,
      confirmLabel: 'Delete',
    });
    if (!ok) return;

    try {
      setDeletingId(id);
      await apiClient.delete(`/campaigns/${id}`);
      await queryClient.invalidateQueries({ queryKey: ['campaigns'] });
    } catch (err: any) {
      toast.error('Failed to delete campaign', { description: err?.response?.data?.error?.message || err.message });
    } finally {
      setDeletingId(null);
    }
  };

  return (
    <div className="p-4 sm:p-8 space-y-6">
      <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-white tracking-tight">Marketing Campaigns</h1>
          <p className="text-sm text-slate-400 mt-1">Bulk WhatsApp Template Broadcast Manager & Analytics</p>
        </div>

        <button
          onClick={() => setIsCreateOpen(true)}
          className="w-full sm:w-auto justify-center bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold px-4 py-2.5 rounded-xl flex items-center shadow-lg shadow-emerald-500/20 transition-all text-sm"
        >
          <Plus className="w-4 h-4 mr-2 stroke-[3]" />
          Create Campaign
        </button>
      </div>

      {pauseActive && (
        <div className="p-4 rounded-xl bg-rose-500/10 border border-rose-500/30 text-sm text-rose-200 flex gap-3">
          <ShieldAlert className="w-5 h-5 text-rose-400 shrink-0 mt-0.5" />
          <div className="min-w-0">
            <div className="font-bold text-rose-300">
              {org.messagingPauseScope === 'ALL' ? 'All template sending is paused' : 'Marketing messages are paused'} to protect your WhatsApp number
            </div>
            <div className="text-xs text-rose-200/80 mt-1 break-words">{org.messagingPauseReason}</div>
            <div className="text-[11px] text-rose-200/60 mt-1">
              {org.messagingPausedUntil
                ? `Resumes automatically on ${new Date(org.messagingPausedUntil).toLocaleString()}.`
                : 'Contact support to review and resume your account.'}
            </div>
          </div>
        </div>
      )}

      {isLoading ? (
        <div className="text-center py-12 text-slate-500">Loading campaign dispatches...</div>
      ) : (
        <div className="bg-slate-900 border border-slate-800 rounded-2xl overflow-x-auto shadow-xl">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="bg-slate-950/60 border-b border-slate-800 text-xs uppercase tracking-wider text-slate-400 font-semibold">
                <th className="py-4 px-6">Campaign Name</th>
                <th className="py-4 px-6">Template</th>
                <th className="py-4 px-6">Status</th>
                <th className="py-4 px-6">Total Audience</th>
                <th className="py-4 px-6">Sent / Delivered / Read</th>
                <th className="py-4 px-6">Rates (Del / Read)</th>
                <th className="py-4 px-6">Created At</th>
                <th className="py-4 px-6 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800 text-sm text-slate-200">
              {campaigns?.length === 0 ? (
                <tr>
                  <td colSpan={8} className="text-center py-8 text-slate-500">
                    No marketing campaigns created yet. Click "Create Campaign" to launch a broadcast.
                  </td>
                </tr>
              ) : (
                campaigns?.map((camp: any) => (
                  <tr
                    key={camp.id}
                    onClick={() => setSelectedAnalyticsId(camp.id)}
                    className="hover:bg-slate-800/40 cursor-pointer transition-all"
                  >
                    <td className="py-4 px-6 font-semibold text-white">
                      <div className="flex items-center space-x-2">
                        <span>{camp.name}</span>
                        <BarChart3 className="w-4 h-4 text-emerald-400 opacity-60 group-hover:opacity-100" />
                      </div>
                    </td>
                    <td className="py-4 px-6 text-slate-400">{camp.template?.name || '—'}</td>
                    <td className="py-4 px-6">
                      <span
                        className={`inline-flex items-center px-2.5 py-1 rounded-full text-xs font-semibold ${
                          camp.status === 'COMPLETED'
                            ? 'bg-emerald-500/10 text-emerald-400 border border-emerald-500/20'
                            : camp.status === 'PROCESSING'
                            ? 'bg-sky-500/10 text-sky-400 border border-sky-500/20'
                            : 'bg-amber-500/10 text-amber-400 border border-amber-500/20'
                        }`}
                      >
                        {camp.status}
                      </span>
                      {camp.status === 'PAUSED' && camp.pausedReason && (
                        <div className="text-[11px] text-amber-300/80 mt-1 max-w-[260px] whitespace-normal leading-snug">
                          {camp.pausedReason}
                        </div>
                      )}
                    </td>
                    <td className="py-4 px-6 font-semibold">{camp.totalTarget?.toLocaleString()} contacts</td>
                    <td className="py-4 px-6 text-slate-300 text-xs">
                      {camp.sentCount} / <span className="text-emerald-400 font-semibold">{camp.deliveredCount}</span> /{' '}
                      <span className="text-purple-400 font-semibold">{camp.readCount}</span>
                    </td>
                    <td className="py-4 px-6 text-xs">
                      <span className="text-emerald-400 font-bold">{camp.deliveryRate}%</span> /{' '}
                      <span className="text-purple-400 font-bold">{camp.readRate}%</span>
                    </td>
                    <td className="py-4 px-6 text-slate-400 text-xs">
                      {new Date(camp.createdAt).toLocaleDateString()}
                    </td>
                    <td className="py-4 px-6 text-right whitespace-nowrap">
                      <div className="inline-flex items-center justify-end space-x-2">
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            setSelectedAnalyticsId(camp.id);
                          }}
                          title="View Detailed Analytics & Status Tabs"
                          className="px-2.5 py-1.5 bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-400 border border-emerald-500/20 rounded-lg text-xs font-semibold flex items-center transition-all"
                        >
                          <BarChart3 className="w-3.5 h-3.5 mr-1.5" />
                          Analytics
                        </button>
                        {(camp.status === 'PROCESSING' || camp.status === 'SCHEDULED') && (
                          <button
                            onClick={(e) => handlePauseCampaign(camp.id, camp.name, e)}
                            disabled={pausingId === camp.id}
                            title="Stop sending — unsent messages stay queued"
                            className="px-2.5 py-1.5 bg-rose-500/10 hover:bg-rose-500/20 text-rose-400 border border-rose-500/20 rounded-lg text-xs font-semibold flex items-center transition-all disabled:opacity-50"
                          >
                            <PauseCircle className="w-3.5 h-3.5 mr-1.5" />
                            Pause
                          </button>
                        )}
                        {camp.status === 'PAUSED' && (
                          <button
                            onClick={(e) => handleRetryCampaign(camp.id, camp.name, e)}
                            disabled={retryingId === camp.id}
                            title="Resume Pending Unsent Messages"
                            className="px-2.5 py-1.5 bg-amber-500/10 hover:bg-amber-500/20 text-amber-400 border border-amber-500/20 rounded-lg text-xs font-semibold flex items-center transition-all disabled:opacity-50"
                          >
                            <RotateCw className={`w-3.5 h-3.5 mr-1.5 ${retryingId === camp.id ? 'animate-spin' : ''}`} />
                            Resume
                          </button>
                        )}
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            setRelaunchFromCampaign(camp);
                          }}
                          title="Relaunch — same template & settings, same recipients by default (or pick a different audience)"
                          className="px-2.5 py-1.5 bg-sky-500/10 hover:bg-sky-500/20 text-sky-400 border border-sky-500/20 rounded-lg text-xs font-semibold flex items-center transition-all"
                        >
                          <Repeat className="w-3.5 h-3.5 mr-1.5" />
                          Relaunch
                        </button>
                        <button
                          onClick={(e) => handleDeleteCampaign(camp.id, camp.name, e)}
                          disabled={deletingId === camp.id}
                          title="Delete Campaign"
                          className="p-2 text-rose-400 hover:text-rose-300 hover:bg-rose-500/10 rounded-lg transition-all disabled:opacity-50"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      )}

      <CreateCampaignModal isOpen={isCreateOpen} onClose={() => setIsCreateOpen(false)} />
      <CreateCampaignModal
        isOpen={Boolean(relaunchFromCampaign)}
        onClose={() => setRelaunchFromCampaign(null)}
        copyFrom={relaunchFromCampaign}
      />
      <CampaignAnalyticsModal
        isOpen={Boolean(selectedAnalyticsId)}
        campaignId={selectedAnalyticsId}
        onClose={() => setSelectedAnalyticsId(null)}
      />
    </div>
  );
};
