import { PROFILE_CAPACITY_MIB } from './capacity-limits.mjs';

export const CAPACITY_WARNING_PERCENT = 80;
export const CAPACITY_GUIDANCE = 'Kapasite dolmak üzere. Yapılacaklar: güncel bir yedek alın, kayıtları İçe/Dışa aktar sayfasından dışa aktarın ve yeni mali yıl için yeni bir şirket profili başlatın. Gelişmiş kullanıcılar ZENTRA_CAPACITY_MIB ile sınırı yükseltebilir (bkz. docs/PERFORMANCE.md).';
const percent = (used, maximum) => Math.min(100, Math.floor(used * 100 / maximum));

/** Read-only capacity usage for the health/settings indicator; same measurement as the write gate. */
export function capacityStatus(service, user, companyId) {
  return service._readTransaction(() => {
    service._authorize(user, companyId);
    let budget;
    try { budget = service._cashflowVerificationBudget(); }
    catch (error) {
      if (error?.code !== 'CASHFLOW_SOURCE_TOO_LARGE') throw error;
      return { capacityMiB: PROFILE_CAPACITY_MIB, percent: 100, warning: true, full: true, guidance: CAPACITY_GUIDANCE };
    }
    const parts = { rows: percent(budget.registeredRows, budget.maximumRows), rawBytes: percent(budget.rawBytes, budget.maximumBytes), normalizedBytes: percent(budget.normalizedBytes, budget.maximumBytes), proofLogicalBytes: percent(budget.proofWork.logicalBytes, budget.proofWork.maximumBytes) };
    const used = Math.max(...Object.values(parts)), warning = used >= CAPACITY_WARNING_PERCENT;
    return { capacityMiB: PROFILE_CAPACITY_MIB, percent: used, parts, registeredRows: budget.registeredRows, maximumRows: budget.maximumRows, normalizedBytes: budget.normalizedBytes, maximumBytes: budget.maximumBytes, warning, full: false, guidance: warning ? CAPACITY_GUIDANCE : null };
  });
}
