param(
    [Parameter(Mandatory)][string]$SoakLog,
    [Parameter(Mandatory)][string]$LockLog,
    [int]$TimeoutSeconds = 7800,
    [ValidateRange(1, 60)][int]$SampleSeconds = 10
)

$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;

public static class ConsoleLockState {
    [DllImport("kernel32.dll")]
    private static extern uint WTSGetActiveConsoleSessionId();

    [DllImport("wtsapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool WTSQuerySessionInformation(IntPtr server, uint session, int infoClass,
        out IntPtr buffer, out int bytes);

    [DllImport("wtsapi32.dll")]
    private static extern void WTSFreeMemory(IntPtr buffer);

    public static string Read() {
        uint session = WTSGetActiveConsoleSessionId();
        if (session == uint.MaxValue) return "unknown";
        const int WTSSessionInfoEx = 25;
        IntPtr buffer;
        int bytes;
        if (!WTSQuerySessionInformation(IntPtr.Zero, session, WTSSessionInfoEx, out buffer, out bytes)) {
            throw new Win32Exception(Marshal.GetLastWin32Error());
        }
        try {
            // WTSINFOEXW has an eight-byte-aligned union, starting with SessionId, SessionState and SessionFlags.
            const int dataOffset = 8;
            const int flagsOffset = dataOffset + 8;
            if (bytes < flagsOffset + 4 || Marshal.ReadInt32(buffer) != 1 ||
                unchecked((uint)Marshal.ReadInt32(buffer, dataOffset)) != session) {
                throw new InvalidOperationException("Unexpected WTSINFOEXW layout.");
            }
            switch (Marshal.ReadInt32(buffer, flagsOffset)) {
                case 0: return "locked";
                case 1: return "unlocked";
                default: return "unknown";
            }
        } finally {
            WTSFreeMemory(buffer);
        }
    }
}
'@

$deadline = [DateTimeOffset]::UtcNow.AddSeconds($TimeoutSeconds)
do {
    $point = Get-Content -LiteralPath $SoakLog -Tail 1 | ConvertFrom-Json
    [ordered]@{
        time = [DateTimeOffset]::UtcNow.ToString('o')
        state = [ConsoleLockState]::Read()
        sampleTime = $point.wallTime
        ticks = $point.ticks
        finished = $point.finished
    } | ConvertTo-Json -Compress | Add-Content -LiteralPath $LockLog -Encoding utf8
    if ($point.finished) { break }
    Start-Sleep -Seconds $SampleSeconds
} while ([DateTimeOffset]::UtcNow -lt $deadline)
