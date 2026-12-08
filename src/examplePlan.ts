import raw from './plans/example.json';
import { parseApartment, type ApartmentDoc } from './plan';

/** Synthetic two-bedroom used when the page opens. Same file as public/plans/example.json. */
export const examplePlan: ApartmentDoc = parseApartment(raw);
