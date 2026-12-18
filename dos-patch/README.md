# BCOS DOS patch artifact

This directory provides an isolated DOS driver prototype. It does not modify or replace historical MS-DOS 4.0 sources.

`BCOS.SYS` is a buildable device-driver header and initialization stub. It currently:

- publishes a separate `BCOS$` character-device name;
- handles DOS device-driver strategy and interrupt entry points;
- marks unknown device commands as unsupported;
- leaves the actual INT 60h host transport as a separate implementation boundary.

This is intentionally not a complete DOS boot patch. It must not be presented as a working BCOS blockchain device until it is connected to the verified execution state, block context, and storage/transfer syscalls.

Build from Windows PowerShell:

```powershell
$env:FASM = "C:\path\to\FASM.EXE"
.\dos-patch\build.ps1
```
