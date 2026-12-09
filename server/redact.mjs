import os from "node:os";

const REDACTED = "[redacted]";

const IPV4_PATTERN = /(?<![\d.])(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?![\d.])/g;

/** Candidate IPv6 addresses. Filtered further in redactIpv6Candidate so timestamps like 01:02:03 are left alone. */
const IPV6_CANDIDATE_PATTERN = /(?<![\w:])(?:[0-9a-f]{0,4}:){2,7}[0-9a-f]{0,4}(?![\w:])/gi;

/** URL query parameters that sites (e.g. YouTube's googlevideo.com) use to embed the requester's IP. */
const IP_QUERY_PARAM_PATTERN = /([?&](?:ip|ipbits|sip|source_?ip|client_?ip|remote_?addr)=)[^&\s"']*/gi;

/** Addresses of this machine's network interfaces, redacted wherever they appear (e.g. URL-encoded). */
const localAddresses = Object.values(os.networkInterfaces())
    .flat()
    .map((networkInterface) => networkInterface?.address)
    .filter((address) => address && address !== "127.0.0.1" && address !== "::1");

function redactIpv6Candidate(match) {
    const colonCount = match.split(":").length - 1;
    const looksLikeIpv6 = (match.includes("::") && /[0-9a-f]/i.test(match)) || colonCount >= 4;
    return looksLikeIpv6 ? REDACTED : match;
}

/** Removes IP addresses (in particular, the server's own) from a line of log output. */
export function redactSensitiveInfo(text) {
    let result = text.replace(IP_QUERY_PARAM_PATTERN, `$1${REDACTED}`);
    for (const address of localAddresses) {
        result = result.replaceAll(address, REDACTED).replaceAll(encodeURIComponent(address), REDACTED);
    }
    return result.replace(IPV4_PATTERN, REDACTED).replace(IPV6_CANDIDATE_PATTERN, redactIpv6Candidate);
}
