// Native workerd module, loaded only for a configured send_email binding.
declare module "cloudflare:email" {
  export class EmailMessage {
    constructor(from: string, to: string, raw: string)
    readonly from: string
    readonly to: string
  }
}
