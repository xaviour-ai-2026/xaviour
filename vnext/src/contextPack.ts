/**
 * Context pack: the bounded, pseudonymized input for one model call (Architecture v1, section 15, amendment A2).
 * partyId is the identity. A pseudonym token is a privacy label that exists only inside one pack:
 * it is created here, used to translate the model's output back to partyIds, and then discarded.
 * The same party gets a different token in the next pack, and nothing downstream may key on a token.
 */
import type { PartyGraph } from "./trust.ts";

export class ContextPack {
  readonly id: string;
  private tokenByParty = new Map<string, string>();
  private partyByToken = new Map<string, string>();
  private next: number;
  private readonly graph: PartyGraph;

  /** `seq` shifts the numbering so that two packs never agree on tokens by accident. */
  constructor(id: string, seq: number, graph: PartyGraph) { this.id = id; this.graph = graph; this.next = 1 + ((seq * 7) % 90); }

  tokenFor(partyId: string): string {
    let t = this.tokenByParty.get(partyId);
    if (!t) { t = `PERSON_${this.next++}`; this.tokenByParty.set(partyId, t); this.partyByToken.set(t, partyId); }
    return t;
  }
  partyFor(token: string): string | undefined { return this.partyByToken.get(token); }
  /** The token a party already has in this pack, without creating one (the token list stays as pseudonymize made it). */
  existingTokenFor(partyId: string): string | undefined { return this.tokenByParty.get(partyId); }
  tokens(): string[] { return [...this.partyByToken.keys()]; }

  /** Replace addresses, handles and first names of known participants with tokens; mask long digit runs. */
  pseudonymize(text: string, identities: string[]): string {
    let out = text;
    for (const identity of identities) {
      const party = this.graph.resolve(identity);
      const token = this.tokenFor(party.id);
      const names = [...this.graph.identitiesOf(party.id), party.display, party.display.split(" ")[0]!].filter((n) => n.length > 2);
      for (const n of names.sort((a, b) => b.length - a.length)) out = out.split(n).join(token).split(n.toLowerCase()).join(token);
    }
    return out.replace(/\d{6,}/g, "[NUM]");
  }

  /** Put real names back, at the display boundary only. */
  reidentify(text: string): string {
    let out = text;
    // Longest tokens first, so PERSON_1 never rewrites the start of PERSON_12.
    for (const [token, partyId] of [...this.partyByToken].sort((x, y) => y[0].length - x[0].length)) out = out.split(token).join(this.graph.parties.get(partyId)?.display.split(" ")[0] ?? token);
    return out;
  }
}
