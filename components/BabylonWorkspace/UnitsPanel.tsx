import React from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import {
  Building2, ChevronRight, Compass, Layers, Mail, Phone, Ruler, X,
  Plus, Trash2, Settings2, Check, PackageOpen, Crosshair,
} from 'lucide-react';
import {
  CONTACT_EMAIL, autoFocus, enquiryMailto, formatPrice, formatPriceFull,
  type FloorView,
  type UnitInfo,
} from './unitsData';
import { defaultUnitsConfig, sortedFloors, unitsOnFloor, type UnitsConfig, type UnitsSyncStatus } from './unitsConfig';
import { showToast } from '../utils/toast';

interface UnitsPanelProps {
  config: UnitsConfig;
  onChange: (config: UnitsConfig) => void;
  selected: UnitInfo | null;
  onSelect: (unit: UnitInfo) => void;
  open: boolean;
  setOpen: (open: boolean) => void;
  /** Editor is admin-only: clients see exactly what was published, nothing editable. */
  isAdmin?: boolean;
  /** Where the inventory came from / whether the last publish landed. */
  syncStatus?: UnitsSyncStatus;
  syncError?: string | null;
  /**
   * The level the workspace camera / "Choose your floor" picker is on. Both used to keep
   * their own floor state, so entering Level 3 there left this panel showing L1's units and
   * the two controls read as unrelated (reported as "ethu connect illatha maarium irukku").
   */
  currentLevel?: number | null;
  /** A floor tab also moves the camera and cutaway to that level. */
  onFloorSelect?: (level: number) => void;
  /** Current camera target Y - what the editor's "Use view" button captures as a floor height. */
  getCameraTargetY?: () => number | null;
  /** Current camera framing, saved with that same press so "Enter level" returns to it. */
  getFloorView?: () => FloorView | null;
}

const STATUS_STYLE: Record<UnitInfo['status'], string> = {
  available: 'text-emerald-300 bg-emerald-400/10 border-emerald-400/30',
  reserved: 'text-amber-300 bg-amber-400/10 border-amber-400/30',
  sold: 'text-gray-400 bg-white/5 border-white/15',
};

const newId = () => `u_${Math.random().toString(36).slice(2, 9)}`;

/**
 * Units / Offers - sales layer of the workspace.
 *
 * Data comes from the admin-owned config (unitsConfig.ts). The panel itself is stateless
 * about the scene: selecting a unit only calls `onSelect`, and BabylonWorkspace turns that
 * into a camera move, which is what lets the same panel be reused in the public
 * /demo/:shareId viewer.
 *
 * Two deliberately boring but important states:
 *  - no units published  -> friendly empty state (never fake inventory for a client)
 *  - admin with no units -> "Load sample" / "Add floor" to get started
 */
const UnitsPanel: React.FC<UnitsPanelProps> = ({
  config, onChange, selected, onSelect, open, setOpen, isAdmin = false, syncStatus, syncError,
  currentLevel = null, onFloorSelect, getCameraTargetY, getFloorView,
}) => {
  const floors = React.useMemo(() => sortedFloors(config), [config]);
  const [floor, setFloor] = React.useState<number | null>(() => selected?.floor ?? floors[0]?.level ?? null);
  const [editing, setEditing] = React.useState(false);

  // Keep the visible floor valid as the admin edits/clears floors.
  React.useEffect(() => {
    if (floors.length === 0) { setFloor(null); return; }
    if (floor === null || !floors.some((f) => f.level === floor)) setFloor(floors[0].level);
  }, [floors, floor]);

  React.useEffect(() => {
    if (selected) setFloor(selected.floor);
  }, [selected]);

  // Follow the workspace's own level so this panel and the floor picker always show the
  // same storey (see the currentLevel prop comment).
  React.useEffect(() => {
    if (typeof currentLevel === 'number') setFloor(currentLevel);
  }, [currentLevel]);

  const list = floor === null ? [] : unitsOnFloor(config, floor);
  const available = config.units.filter((u) => u.status === 'available').length;
  const floorLabel = floors.find((f) => f.level === floor);

  const updateUnit = (id: string, patch: Partial<UnitInfo>) => {
    onChange({
      ...config,
      units: config.units.map((u) => (u.id === id ? { ...u, ...patch } : u)),
    });
  };

  const addUnit = () => {
    if (floors.length === 0) return;
    const level = floor ?? floors[0].level;
    const count = unitsOnFloor(config, level).length;
    const levels = floors.map((f) => f.level);
    onChange({
      ...config,
      units: [
        ...config.units,
        {
          id: newId(),
          code: `Unit ${count + 1}`,
          floor: level,
          faces: '',
          levels: 1,
          area: 0,
          price: 0,
          bedrooms: 1,
          status: 'available',
          focus: autoFocus(level, count, count + 1, Math.min(...levels), Math.max(...levels)),
        },
      ],
    });
  };

  const addFloor = () => {
    const nextLevel = floors.length ? Math.max(...floors.map((f) => f.level)) + 1 : 1;
    onChange({ ...config, floors: [...config.floors, { level: nextLevel, name: `Level ${nextLevel}` }] });
    setFloor(nextLevel);
  };

  return (
    <div className="absolute top-3 right-3 z-30 flex flex-col items-end gap-2 pointer-events-none">
      {!open && (
        <button
          type="button"
          onClick={() => setOpen(true)}
          className="nz-units-toggle pointer-events-auto flex items-center gap-2 rounded-full px-3.5 py-2 text-xs font-medium text-white/90 hover:text-white transition-colors"
          aria-label={`Show units and offers (${available} available)`}
        >
          <Building2 className="w-4 h-4" />
          Units
          <span className="rounded-full bg-cyan-400/20 border border-cyan-300/30 px-1.5 py-0.5 text-[10px] text-cyan-200">
            {available}
          </span>
        </button>
      )}

      <AnimatePresence>
        {open && (
          <motion.aside
            initial={{ opacity: 0, x: 24 }}
            animate={{ opacity: 1, x: 0 }}
            exit={{ opacity: 0, x: 24 }}
            transition={{ duration: 0.22, ease: 'easeOut' }}
            className="nz-units-panel pointer-events-auto"
            aria-label="Units and offers"
          >
            <header className="flex items-start justify-between gap-2 px-4 pt-3.5 pb-2">
              <div>
                <h2 className="text-sm font-semibold tracking-wide text-white">
                  {editing ? 'Manage units' : 'Units & Offers'}
                </h2>
                <p className="text-[11px] text-white/50">
                  {editing
                    ? ({
                        loading: 'Loading published units…',
                        saving: 'Publishing changes…',
                        cloud: 'Saved for this model · its client link shows exactly this',
                        local: 'Saved on this device only',
                        error: syncError ? `Not published: ${syncError}` : 'Not published',
                      }[syncStatus ?? 'local'])
                    : `${available} of ${config.units.length} available${config.units.length ? ' · click a unit to fly to it' : ''}`}
                </p>
              </div>
              <div className="flex items-center gap-1">
                {isAdmin && (
                  <button
                    type="button"
                    onClick={() => setEditing((v) => !v)}
                    className={`rounded-full p-1.5 transition-colors ${editing ? 'text-cyan-300 bg-cyan-400/15' : 'text-white/60 hover:text-white hover:bg-white/10'}`}
                    aria-label={editing ? 'Done editing units' : 'Manage units'}
                    aria-pressed={editing}
                  >
                    {editing ? <Check className="w-4 h-4" /> : <Settings2 className="w-4 h-4" />}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => { setEditing(false); setOpen(false); }}
                  className="rounded-full p-1.5 text-white/60 hover:text-white hover:bg-white/10 transition-colors"
                  aria-label="Close units panel"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </header>

            {editing && isAdmin ? (
              <div className="min-h-0 flex-1 overflow-y-auto px-3 py-2 space-y-3">
                <section>
                  <div className="flex items-center justify-between px-1 pb-1">
                    <h3 className="text-[11px] uppercase tracking-wider text-white/45">Floors</h3>
                    <button type="button" onClick={addFloor}
                      className="inline-flex items-center gap-1 text-[11px] text-cyan-300 hover:text-cyan-200">
                      <Plus className="w-3 h-3" /> Add floor
                    </button>
                  </div>
                  {floors.length === 0 && (
                    <p className="px-1 text-[11px] text-white/40">No floors yet.</p>
                  )}
                  <p className="px-1 pb-1.5 text-[10.5px] leading-snug text-white/40">
                    Frame a storey (orbit, walk or fly) and tap <span className="text-cyan-300">Use view</span> -
                    it saves that level&apos;s slice height <em>and</em> its camera. You can also type the
                    height yourself; what you set is what the cutaway cuts at and where &quot;Enter level&quot; goes.
                  </p>
                  <div className="space-y-1.5">
                    {/* Keyed by the floor's position in the stored array, not by its level
                        number: keying by level remounted the row the instant the number
                        changed, which dropped focus mid-typing and made editing a level
                        number look impossible (typing "2" then "3" ended up as "2", and
                        the row jumped places). */}
                    {config.floors.map((f, index) => (
                      <div key={index} className="nz-unit-card rounded-lg px-2 py-1.5 space-y-1.5">
                        <div className="flex items-center gap-1.5">
                          <input
                            type="number"
                            value={f.level}
                            onChange={(e) => {
                              const next = Number(e.target.value);
                              if (!Number.isFinite(next)) return;
                              onChange({
                                ...config,
                                floors: config.floors.map((x, i) => (i === index ? { ...x, level: next } : x)),
                                units: config.units.map((u) => (u.floor === f.level ? { ...u, floor: next } : u)),
                              });
                              if (floor === f.level) setFloor(next);
                            }}
                            className="nz-input w-14"
                            aria-label={`Level number for ${f.name || 'floor'}`}
                          />
                          <input
                            type="text"
                            value={f.name}
                            onChange={(e) => onChange({
                              ...config,
                              floors: config.floors.map((x, i) => (i === index ? { ...x, name: e.target.value } : x)),
                            })}
                            placeholder="Floor name"
                            className="nz-input flex-1 min-w-0"
                            aria-label={`Name for level ${f.level}`}
                          />
                          <button
                            type="button"
                            onClick={() => onChange({
                              ...config,
                              floors: config.floors.filter((_, i) => i !== index),
                              units: config.units.filter((u) => u.floor !== f.level),
                            })}
                            className="p-1 text-white/40 hover:text-red-300"
                            aria-label={`Delete level ${f.level}`}
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                        {/* The floor's real slab height. Typing one is possible, but "Use view"
                            is the workflow that actually connects the floor to the building: fly
                            to that storey, press it, and "Enter level" + the cutaway then use
                            exactly that plane. */}
                        <div className="flex items-center gap-1.5">
                          <span className="nz-floor-editor-label">Height</span>
                          <input
                            type="number"
                            step={0.1}
                            value={f.height ?? ''}
                            onChange={(e) => {
                              const raw = e.target.value.trim();
                              const next = raw === '' ? undefined : Number(raw);
                              if (next !== undefined && !Number.isFinite(next)) return;
                              onChange({
                                ...config,
                                floors: config.floors.map((x, i) => (i === index ? { ...x, height: next } : x)),
                              });
                            }}
                            placeholder="auto"
                            className="nz-input w-16"
                            aria-label={`Height in metres for level ${f.level}`}
                          />
                          <button
                            type="button"
                            onClick={() => {
                              const y = getCameraTargetY?.();
                              const view = getFloorView?.();
                              const hasHeight = typeof y === 'number' && Number.isFinite(y);
                              if (!hasHeight && !view) {
                                // Returning silently made the button look dead. It only has
                                // something to capture once a model and a camera exist.
                                showToast.info(
                                  'No view to capture yet',
                                  'Load the model, frame the storey you want, then press Use view again.',
                                );
                                return;
                              }
                              // Height (the slice plane) and the camera framing are saved
                              // together, so this level opens exactly as it was set up.
                              onChange({
                                ...config,
                                floors: config.floors.map((x, i) => (i === index
                                  ? { ...x, ...(hasHeight ? { height: y } : {}), ...(view ? { view } : {}) }
                                  : x)),
                              });
                              onFloorSelect?.(f.level);
                            }}
                            className="nz-floor-pick"
                            title="Use the height the camera is looking at (fly to this storey first)"
                          >
                            <Crosshair className="w-3 h-3" />
                            Use view
                          </button>
                          <span className="nz-floor-editor-hint">
                            {f.height === undefined ? 'estimated' : f.view ? 'set + view' : 'set'}
                          </span>
                        </div>
                      </div>
                    ))}
                  </div>
                </section>

                <section>
                  <div className="flex items-center justify-between px-1 pb-1">
                    <h3 className="text-[11px] uppercase tracking-wider text-white/45">Units</h3>
                    <button type="button" onClick={addUnit} disabled={floors.length === 0}
                      className="inline-flex items-center gap-1 text-[11px] text-cyan-300 hover:text-cyan-200 disabled:opacity-40">
                      <Plus className="w-3 h-3" /> Add unit
                    </button>
                  </div>
                  {config.units.length === 0 && (
                    <p className="px-1 text-[11px] text-white/40">No units yet.</p>
                  )}
                  <div className="space-y-1.5">
                    {config.units.map((u) => (
                      <div key={u.id} className="nz-unit-card rounded-lg px-2 py-2 space-y-1.5">
                        <div className="flex items-center gap-1.5">
                          <input
                            type="text" value={u.code}
                            onChange={(e) => updateUnit(u.id, { code: e.target.value })}
                            placeholder="Unit name"
                            className="nz-input flex-1 min-w-0" aria-label="Unit name" />
                          <select
                            value={u.floor}
                            onChange={(e) => updateUnit(u.id, { floor: Number(e.target.value) })}
                            className="nz-input w-16" aria-label="Unit floor">
                            {floors.map((f) => <option key={f.level} value={f.level}>L{f.level}</option>)}
                          </select>
                          <button type="button"
                            onClick={() => onChange({ ...config, units: config.units.filter((x) => x.id !== u.id) })}
                            className="p-1 text-white/40 hover:text-red-300" aria-label={`Delete ${u.code}`}>
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                        <div className="flex items-center gap-1.5">
                          <input type="text" value={u.faces}
                            onChange={(e) => updateUnit(u.id, { faces: e.target.value })}
                            placeholder="Faces" className="nz-input flex-1 min-w-0" aria-label="Unit facing" />
                          <input type="number" value={u.area}
                            onChange={(e) => updateUnit(u.id, { area: Number(e.target.value) })}
                            placeholder="sqft" className="nz-input w-20" aria-label="Unit area" />
                        </div>
                        <div className="flex items-center gap-1.5">
                          <input type="number" value={u.price}
                            onChange={(e) => updateUnit(u.id, { price: Number(e.target.value) })}
                            placeholder="Price ₹" className="nz-input flex-1 min-w-0" aria-label="Unit price in rupees" />
                          <input type="number" value={u.bedrooms}
                            onChange={(e) => updateUnit(u.id, { bedrooms: Number(e.target.value) })}
                            placeholder="Beds" className="nz-input w-14" aria-label="Bedrooms" />
                          <select value={u.status}
                            onChange={(e) => updateUnit(u.id, { status: e.target.value as UnitInfo['status'] })}
                            className="nz-input w-24" aria-label="Unit status">
                            <option value="available">Available</option>
                            <option value="reserved">Reserved</option>
                            <option value="sold">Sold</option>
                          </select>
                        </div>
                      </div>
                    ))}
                  </div>
                  <div className="flex items-center justify-between px-1 pt-2 gap-2">
                    <div className="flex items-center gap-3">
                      <button type="button"
                        onClick={() => onChange({
                          version: 1,
                          floors: [
                            { level: 1, name: 'Garden residences' },
                            { level: 2, name: 'Sky residences' },
                          ],
                          units: [],
                        })}
                        className="text-[11px] text-white/45 hover:text-white/75">
                        Empty layout
                      </button>
                      <button type="button"
                        onClick={() => onChange(defaultUnitsConfig())}
                        className="text-[11px] text-white/45 hover:text-white/75">
                        Load sample
                      </button>
                    </div>
                    <span className="text-[11px] text-white/30">{config.units.length} units</span>
                  </div>
                </section>
              </div>
            ) : config.units.length === 0 ? (
              <div className="flex flex-col items-center gap-2 px-5 py-8 text-center">
                <PackageOpen className="w-8 h-8 text-white/30" />
                <p className="text-sm text-white/80">No units published yet</p>
                <p className="text-[11px] text-white/45">
                  {isAdmin
                    ? 'Use the gear above to add floors and units.'
                    : 'The sales team will publish available units here soon.'}
                </p>
                {isAdmin && (
                  <button type="button" onClick={() => setEditing(true)}
                    className="mt-1 rounded-lg bg-cyan-400/90 px-3 py-1.5 text-[11px] font-semibold text-slate-900 hover:bg-cyan-300">
                    Set up units
                  </button>
                )}
              </div>
            ) : (
              <>
                <div className="flex gap-1 px-3 pb-2" role="tablist" aria-label="Floors">
                  {floors.map((f) => (
                    <button
                      key={f.level}
                      type="button"
                      role="tab"
                      aria-selected={floor === f.level}
                      onClick={() => { setFloor(f.level); onFloorSelect?.(f.level); }}
                      className={`nz-units-tab flex-1 rounded-lg px-2 py-1.5 text-[11px] font-medium transition-colors ${
                        floor === f.level ? 'is-active text-white' : 'text-white/55 hover:text-white/85'
                      }`}
                    >
                      L{f.level}
                    </button>
                  ))}
                </div>

                <div className="px-4 pb-1 text-[11px] uppercase tracking-wider text-white/40 truncate">
                  {floorLabel ? `Level ${floorLabel.level} · ${floorLabel.name || 'Unnamed floor'}` : '—'}
                </div>

                <div className="min-h-0 flex-1 overflow-y-auto px-3 py-2 space-y-2">
                  {list.length === 0 && (
                    <p className="px-1 py-3 text-[11px] text-white/40">No units on this floor.</p>
                  )}
                  {list.map((unit) => {
                    const isSelected = selected?.id === unit.id;
                    return (
                      <button
                        key={unit.id}
                        type="button"
                        onClick={() => onSelect(unit)}
                        className={`nz-unit-card w-full text-left rounded-xl px-3 py-2.5 transition-colors ${isSelected ? 'is-selected' : ''}`}
                        aria-pressed={isSelected}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[13px] font-semibold text-white truncate">{unit.code}</span>
                          <span className={`shrink-0 rounded-full border px-1.5 py-0.5 text-[10px] capitalize ${STATUS_STYLE[unit.status]}`}>
                            {unit.status}
                          </span>
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-white/60">
                          {unit.faces && <span className="inline-flex items-center gap-1"><Compass className="w-3 h-3" />{unit.faces}</span>}
                          <span className="inline-flex items-center gap-1"><Layers className="w-3 h-3" />{unit.levels} level{unit.levels > 1 ? 's' : ''}</span>
                          {unit.area > 0 && (
                            <span className="inline-flex items-center gap-1"><Ruler className="w-3 h-3" />{unit.area.toLocaleString('en-IN')} sqft</span>
                          )}
                        </div>
                        <div className="mt-1 flex items-center justify-between">
                          <span className="text-[12px] font-medium text-cyan-200">{formatPrice(unit.price)}</span>
                          <ChevronRight className={`w-4 h-4 transition-transform ${isSelected ? 'text-cyan-300 translate-x-0.5' : 'text-white/30'}`} />
                        </div>
                      </button>
                    );
                  })}
                </div>

                <AnimatePresence>
                  {selected && (
                    <motion.footer
                      initial={{ opacity: 0, y: 12 }}
                      animate={{ opacity: 1, y: 0 }}
                      exit={{ opacity: 0, y: 12 }}
                      transition={{ duration: 0.18 }}
                      className="nz-units-detail px-4 py-3"
                    >
                      <div className="flex items-baseline justify-between gap-2">
                        <h3 className="text-sm font-semibold text-white truncate">{selected.code}</h3>
                        <span className="shrink-0 text-xs text-cyan-200" title={formatPriceFull(selected.price)}>
                          {formatPrice(selected.price)}
                        </span>
                      </div>
                      <dl className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 text-[11px]">
                        <div className="flex justify-between border-b border-white/10 pb-0.5">
                          <dt className="text-white/45">FACES</dt><dd className="text-white/85 truncate">{selected.faces || '—'}</dd>
                        </div>
                        <div className="flex justify-between border-b border-white/10 pb-0.5">
                          <dt className="text-white/45">LEVELS</dt><dd className="text-white/85">{selected.levels}</dd>
                        </div>
                        <div className="flex justify-between border-b border-white/10 pb-0.5">
                          <dt className="text-white/45">AREA</dt><dd className="text-white/85">{selected.area > 0 ? `${selected.area.toLocaleString('en-IN')} sqft` : '—'}</dd>
                        </div>
                        <div className="flex justify-between border-b border-white/10 pb-0.5">
                          <dt className="text-white/45">BEDS</dt><dd className="text-white/85">{selected.bedrooms || '—'}</dd>
                        </div>
                      </dl>
                      <a
                        href={enquiryMailto(selected)}
                        className="mt-3 flex items-center justify-center gap-2 rounded-xl bg-cyan-400/90 px-3 py-2 text-xs font-semibold text-slate-900 hover:bg-cyan-300 transition-colors"
                      >
                        <Phone className="w-3.5 h-3.5" />
                        Book a call
                      </a>
                      <a
                        href={`mailto:${CONTACT_EMAIL}`}
                        className="mt-2 flex items-center justify-center gap-2 text-[11px] text-white/60 hover:text-white transition-colors"
                      >
                        <Mail className="w-3 h-3" />
                        Email the sales team
                      </a>
                    </motion.footer>
                  )}
                </AnimatePresence>
              </>
            )}
          </motion.aside>
        )}
      </AnimatePresence>
    </div>
  );
};

export default UnitsPanel;
