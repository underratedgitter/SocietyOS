import { fetchAllPages } from './pagination';
import type { PassView } from './types';

export function fetchAllPasses(societyId: string): Promise<PassView[]> {
  return fetchAllPages<PassView>('/api/v1/visitor-passes', { societyId });
}
