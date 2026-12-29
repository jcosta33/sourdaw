/// <reference lib="dom" />

/** The deliberately small jsdom surface for webview security tests. */
declare module 'jsdom' {
    export class JSDOM {
        constructor(html: string, options: { runScripts: 'dangerously' });
        readonly window: { document: Document };
    }
}
