$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Threading;

public static class JsKey {
    [StructLayout(LayoutKind.Sequential)]
    struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }

    [StructLayout(LayoutKind.Sequential)]
    struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }

    [StructLayout(LayoutKind.Explicit)]
    struct INPUTUNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }

    [StructLayout(LayoutKind.Sequential)]
    struct INPUT { public uint type; public INPUTUNION u; }

    [DllImport("user32.dll", SetLastError = true)]
    static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

    const uint INPUT_KEYBOARD = 1;
    const uint KEYUP = 0x0002;
    const uint UNICODE = 0x0004;
    const uint EXTENDED = 0x0001;

    static INPUT Key(ushort vk, ushort scan, uint flags) {
        INPUT i = new INPUT();
        i.type = INPUT_KEYBOARD;
        i.u.ki = new KEYBDINPUT { wVk = vk, wScan = scan, dwFlags = flags, time = 0, dwExtraInfo = IntPtr.Zero };
        return i;
    }

    static bool IsExtended(int vk) {
        return (vk >= 0x21 && vk <= 0x28) || vk == 0x2D || vk == 0x2E || vk == 0x2C || vk == 0x5B || vk == 0x5C || vk == 0x5D || vk == 0x90;
    }

    static void Send(INPUT[] inputs) {
        SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT)));
    }

    public static void TypeText(string text) {
        foreach (char ch in text) {
            INPUT[] ins = new INPUT[2];
            ins[0] = Key(0, (ushort)ch, UNICODE);
            ins[1] = Key(0, (ushort)ch, UNICODE | KEYUP);
            Send(ins);
            Thread.Sleep(1);
        }
    }

    public static void PressKeys(int[] vks) {
        INPUT[] list = new INPUT[vks.Length * 2];
        int n = 0;
        for (int i = 0; i < vks.Length; i++) {
            uint f = IsExtended(vks[i]) ? EXTENDED : 0;
            list[n++] = Key((ushort)vks[i], 0, f);
        }
        for (int i = vks.Length - 1; i >= 0; i--) {
            uint f = (IsExtended(vks[i]) ? EXTENDED : 0) | KEYUP;
            list[n++] = Key((ushort)vks[i], 0, f);
        }
        Send(list);
    }
}
"@

[Console]::Out.WriteLine('READY')
[Console]::Out.Flush()

while ($null -ne ($line = [Console]::In.ReadLine())) {
    try {
        if ($line.StartsWith('T ')) {
            $bytes = [Convert]::FromBase64String($line.Substring(2))
            [JsKey]::TypeText([Text.Encoding]::UTF8.GetString($bytes))
        } elseif ($line.StartsWith('K ')) {
            $parts = $line.Substring(2).Split(',')
            $vks = New-Object 'int[]' $parts.Length
            for ($i = 0; $i -lt $parts.Length; $i++) { $vks[$i] = [int]$parts[$i] }
            [JsKey]::PressKeys($vks)
        } elseif ($line.StartsWith('D ')) {
            Start-Sleep -Milliseconds ([int]$line.Substring(2))
        }
    } catch {
        [Console]::Error.WriteLine('ERR ' + $_.Exception.Message)
    }
}
