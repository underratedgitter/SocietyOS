// Declaration file with no imports on purpose: a .ts file here would be compiled into the API's dist and move main.js
// (see apps/api/test/build-layout.spec.ts). Same values as ResidentRelationship in user-registration.ts.
type ResidentRelationship = 'OWNER' | 'TENANT' | 'FAMILY';
export {};

/** One row of GET /societies/:societyId/residents. Email and phone are for society admins only. */
export interface ResidentListItem {
  userId: string;
  name: string;
  email?: string;
  phone?: string | null;
  status: 'ACTIVE' | 'INVITED' | 'DISABLED' | 'PENDING_APPROVAL';
  requestedRelationship: ResidentRelationship | null;
  requestedFlat: { id: string; flatNumber: string; building: string } | null;
  flats: { id: string; flatNumber: string; building: string; relationship: ResidentRelationship }[];
}

/** One row of GET /societies/:societyId/flats. Email and phone are for society admins only. */
export interface FlatListItem {
  id: string;
  flatNumber: string;
  building: { id: string; name: string };
  residents: { userId: string; name: string; email?: string; phone?: string | null; relationship: ResidentRelationship }[];
}

/**
 * Both lists return a plain array unless `limit` or `cursor` is sent, which switches the
 * response to a CursorPage. Pass the previous page's nextCursor as `cursor`.
 */
export interface ListPageQuery {
  cursor?: string;
  /** 1-100; defaults to 100 once paging is requested. */
  limit?: number;
}
