$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Threading;

public static class JsMouse {
    [StructLayout(LayoutKind.Sequential)]
    struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }

    [StructLayout(LayoutKind.Sequential)]
    struct INPUT { public uint type; public MOUSEINPUT mi; }

    [DllImport("user32.dll", SetLastError = true)]
    static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

    const uint INPUT_MOUSE = 0;
    const uint MOVE = 0x0001;
    const uint LEFTDOWN = 0x0002;
    const uint LEFTUP = 0x0004;
    const uint RIGHTDOWN = 0x0008;
    const uint RIGHTUP = 0x0010;
    const uint WHEEL = 0x0800;
    const uint ABSOLUTE = 0x8000;

    static INPUT Mouse(int dx, int dy, uint flags) {
        INPUT i = new INPUT();
        i.type = INPUT_MOUSE;
        i.mi = new MOUSEINPUT { dx = dx, dy = dy, mouseData = 0, dwFlags = flags, time = 0, dwExtraInfo = IntPtr.Zero };
        return i;
    }

    static void SendMove(int x, int y) {
        SendInput(1, new INPUT[] { Mouse(x, y, MOVE | ABSOLUTE) }, Marshal.SizeOf(typeof(INPUT)));
    }

    public static void Move(int x, int y) {
        SendMove(x, y);
    }

    public static void Wheel(int delta) {
        if (delta == 0) return;
        INPUT i = new INPUT();
        i.type = INPUT_MOUSE;
        i.mi = new MOUSEINPUT { dx = 0, dy = 0, mouseData = unchecked((uint)delta), dwFlags = WHEEL, time = 0, dwExtraInfo = IntPtr.Zero };
        SendInput(1, new INPUT[] { i }, Marshal.SizeOf(typeof(INPUT)));
    }

    public static void Click(int x, int y, int right, int clicks) {
        SendMove(x, y);
        Thread.Sleep(8);
        uint down = right != 0 ? RIGHTDOWN : LEFTDOWN;
        uint up = right != 0 ? RIGHTUP : LEFTUP;
        for (int i = 0; i < clicks; i++) {
            INPUT[] pair = new INPUT[2];
            pair[0] = Mouse(0, 0, down);
            pair[1] = Mouse(0, 0, up);
            SendInput(2, pair, Marshal.SizeOf(typeof(INPUT)));
            if (i + 1 < clicks) Thread.Sleep(45);
        }
    }
}
"@

[Console]::Out.WriteLine('READY')
[Console]::Out.Flush()

while ($null -ne ($line = [Console]::In.ReadLine())) {
    try {
        $parts = $line.Trim().Split(' ')
        if ($parts.Length -eq 3 -and $parts[0] -eq 'M') {
            [JsMouse]::Move([int]$parts[1], [int]$parts[2])
        } elseif ($parts.Length -eq 4 -and $parts[0] -eq 'C') {
            $x = [int]$parts[1]
            $y = [int]$parts[2]
            $kind = $parts[3]
            if ($kind -eq 'r') { [JsMouse]::Click($x, $y, 1, 1) }
            elseif ($kind -eq 'd') { [JsMouse]::Click($x, $y, 0, 2) }
            else { [JsMouse]::Click($x, $y, 0, 1) }
        } elseif ($parts.Length -eq 2 -and $parts[0] -eq 'W') {
            [JsMouse]::Wheel([int]$parts[1])
        }
    } catch {
        [Console]::Error.WriteLine('ERR ' + $_.Exception.Message)
    }
}
