import { useTranslation } from 'react-i18next';
import { useSections } from '../../api/hooks';
import { useSession } from '../../stores/session';

function hasSector(sector: string | null | undefined): boolean {
  return (sector ?? '').trim() !== '';
}

export function SectionSelector() {
  const { data: sections, isLoading } = useSections();
  const selectedSection = useSession((s) => s.selectedSection);
  const setSelectedSection = useSession((s) => s.setSelectedSection);
  const { t } = useTranslation();

  return (
    <div className="flex min-w-0 flex-wrap items-center gap-3">
      <label htmlFor="profile-section-select" className="whitespace-nowrap text-xs text-text-muted">
        {t('step4.select_section_label')}
      </label>
      <select
        id="profile-section-select"
        value={selectedSection ?? ''}
        onChange={(e) => setSelectedSection(e.target.value || null)}
        disabled={isLoading}
        className="h-8 min-w-0 flex-1 rounded-md border border-border bg-surface px-2.5 text-sm text-text-primary outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-60"
      >
        <option value="">{t('step4.section_select_default')}</option>
        {sections?.map((s) => (
          <option key={s.id} value={s.id}>
            {hasSector(s.sector)
              ? t('step4.section_option', {
                  name: s.name,
                  azimuth: s.azimuth.toFixed(1),
                  sector: s.sector,
                })
              : t('step4.section_option_no_sector', {
                  name: s.name,
                  azimuth: s.azimuth.toFixed(1),
                })}
          </option>
        ))}
      </select>
    </div>
  );
}
