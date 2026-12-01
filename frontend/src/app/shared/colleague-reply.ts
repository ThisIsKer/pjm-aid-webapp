import { Component, computed, inject, input } from '@angular/core';
import { DatePipe } from '@angular/common';
import { I18n, TPipe } from '../core/i18n';
import type { MailThread } from '../core/models';

/** True when the thread's latest message is a reply from a DDM / Archiva colleague. */
export function colleagueAnsweredLast(m: MailThread): boolean {
  if (!m.colleagueReplyBy) return false;
  const at = Date.parse(m.colleagueReplyAt ?? '');
  const last = Date.parse(m.lastMessageAt ?? '');
  return Number.isNaN(at) || Number.isNaN(last) || at >= last;
}

/** Badge "replied by <colleague> (DDM / Archiva)": green when that reply is the latest message on the thread. */
@Component({
  selector: 'app-colleague-reply',
  imports: [DatePipe, TPipe],
  template: `
    @if (mail().colleagueReplyBy) {
      <span class="badge" [class.green]="latest()" [title]="(latest() ? 'mail.colleague.latest' : 'mail.colleague.older') | t">
        ↩ {{ 'mail.colleague.by' | t: { n: mail().colleagueReplyBy, org: ('mail.org.' + mail().colleagueReplyOrg | t) } }}@if (mail().colleagueReplyAt) { · {{ mail().colleagueReplyAt | date: 'dd/MM HH:mm' : undefined : i18n.locale() }} }
      </span>
    }
  `,
})
export class ColleagueReply {
  protected readonly i18n = inject(I18n);
  readonly mail = input.required<MailThread>();
  protected readonly latest = computed(() => colleagueAnsweredLast(this.mail()));
}
