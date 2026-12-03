import { useEffect, useState } from 'react';
import { TENANT, TENANT_IG_URL, WORLD } from '../configs';
import type { TierPreset } from '../configs/types';
import { api, type PublicCitizen } from '../services';
import { Modal } from './ui';

const seat = (n: number) => `#${String(n).padStart(4, '0')}`;
const tierOf = (preset: TierPreset) => WORLD.tiers.find((t) => t.preset === preset) ?? null;

/**
 * Papan Pejabat (Mode Lite): Presiden, Wapres, Kabinet Menteri, Naga. Kursi yang belum terisi tampil
 * jelas "KOSONG" (FOMO Pemilu). Presiden/Wapres dari snapshot peta (0 request ekstra); Menteri & Naga
 * = 2 RPC baca ringan saat papan dibuka saja.
 */
export function OfficialsBoard({ open, onClose, citizens }: { open: boolean; onClose: () => void; citizens: PublicCitizen[] }) {
  const head = tierOf('head');
  const deputy = tierOf('deputy');
  const cabinet = tierOf('cabinet');
  const elite = tierOf('elite');
  const [ministers, setMinisters] = useState<PublicCitizen[] | null>(null);
  const [nagas, setNagas] = useState<PublicCitizen[] | null>(null);

  useEffect(() => {
    if (!open) return;
    if (cabinet) api.getTierMembers(cabinet.id, 50).then(setMinisters).catch(() => setMinisters([]));
    if (elite) api.getTierMembers(elite.id, 9).then(setNagas).catch(() => setNagas([]));
  }, [open, cabinet, elite]);

  const president = head ? citizens.find((c) => c.tierId === head.id) : undefined;
  const vice = deputy ? citizens.find((c) => c.tierId === deputy.id) : undefined;
  const cabinetSeats = cabinet ? Math.max(cabinet.seatTitles.length, cabinet.max !== null ? cabinet.max - cabinet.min + 1 : 0) : 0;

  return (
    <Modal open={open} onClose={onClose} title={`🏛️ Papan Pejabat ${WORLD.copy.nationName}`}>
      <div className="space-y-3 text-sm">
        <LeaderCard title={head?.name ?? 'Presiden'} who={president} />
        <LeaderCard title={deputy?.name ?? 'Wakil Presiden'} who={vice} />
        {(!president || !vice) && (
          <a
            href={TENANT_IG_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="block rounded-2xl bg-amber-100 px-3 py-2 text-center text-xs font-black text-amber-900 ring-1 ring-amber-300"
          >
            🗳️ Pemilu segera! Kampanyekan jagoanmu di komentar @{TENANT.igHandle} ↗
          </a>
        )}

        {cabinet && (
          <Section title={`💼 ${cabinet.name}`} list={ministers} total={cabinetSeats} />
        )}
        {elite && <Section title={`🐉 ${elite.name} (9 Naga)`} list={nagas} total={9} />}
      </div>
    </Modal>
  );
}

function LeaderCard({ title, who }: { title: string; who?: PublicCitizen }) {
  return (
    <div className={`rounded-2xl p-3 ${who ? 'bg-amber-50' : 'bg-rose-50 ring-2 ring-rose-300'}`}>
      <div className="text-xs font-bold text-amber-800 uppercase">{title}</div>
      {who ? (
        <div className="text-lg font-black">
          {who.username} <span className="tabular-nums text-muted">{seat(who.citizenNumber)}</span>
        </div>
      ) : (
        <div className="text-lg font-black text-rose-600">KOSONG — ditentukan lewat Pemilu!</div>
      )}
    </div>
  );
}

function Section({ title, list, total }: { title: string; list: PublicCitizen[] | null; total: number }) {
  const empty = list ? Math.max(0, total - list.length) : 0;
  return (
    <div>
      <div className="mb-1 text-xs font-black text-muted uppercase">{title}</div>
      {list === null ? (
        <p className="text-xs text-muted">Memuat…</p>
      ) : (
        <ol className="max-h-60 space-y-1 overflow-y-auto pr-1">
          {list.map((c) => (
            <li key={c.id} className="flex items-center justify-between gap-2 rounded-xl bg-black/5 px-3 py-1.5">
              <span className="min-w-0 truncate">
                <b className="tabular-nums">{seat(c.citizenNumber)}</b> {c.username}
              </span>
              <span className="shrink-0 truncate text-[11px] text-muted">{c.roleTitle}</span>
            </li>
          ))}
          {empty > 0 && (
            <li className="rounded-xl bg-rose-50 px-3 py-1.5 text-center text-xs font-black text-rose-600">
              {empty} kursi masih KOSONG
            </li>
          )}
        </ol>
      )}
    </div>
  );
}
