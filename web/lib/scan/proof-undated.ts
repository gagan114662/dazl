// Visibility only: never changes date verification, approval or sending eligibility.
export function undatedProofProspects<T extends {id:string;name?:string|null;date_status?:string|null;event_date?:string|null;quarantined_at?:number|null}>(rows:readonly T[]):T[]{
 return [...new Map(rows.filter(l=>!!l.name?.trim()&&!l.quarantined_at&&!l.event_date&&l.date_status==='undated').map(l=>[l.id,l])).values()]
}
