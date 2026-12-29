# Run with Windows PowerShell (x64, -Mta) on an unlocked test desktop.
# Exercise real foreground/UIA checks on temporary controls. No SendInput or Cursor submission.
$ErrorActionPreference = 'Stop'
$helper = Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $PSScriptRoot 'CursorWindow.cs')
$tests = @'
partial class CursorWindow {
    static bool simulateLock;
    static void Check(bool ok,string message) { if(!ok)throw new Exception(message); }
    public static void TestFocus() {
        Check(CanWriteLiteral("hello \u4f60\u597d \ud83d\ude80") && CanWriteLiteral(new string('a',2048)),"Valid literal rejected");
        Check(!CanWriteLiteral("") && !CanWriteLiteral("  ") && !CanWriteLiteral(new string('a',2049)),"Invalid size");
        foreach(char c in new[]{'\r','\n','\t','\b','\0',(char)27,(char)127})
            Check(!CanWriteLiteral("text"+c+"more"),"Unsafe control character");
        Console.WriteLine("PASS: locked draft accepts only bounded single-line text");
        var opened=new ManualResetEvent(false);
        var window=new IntPtr();
        var edit=new IntPtr();
        var other=new IntPtr();
        System.Windows.Forms.Form box=null, background=null;
        System.Windows.Forms.TextBox field=null, sink=null;
        var ui=new Thread(new ThreadStart(delegate {
            using(box=new System.Windows.Forms.Form{ShowInTaskbar=false,Width=200,Height=96,Opacity=0.01,Text="Courier focus test"}) {
                field=new System.Windows.Forms.TextBox{Top=4,Left=4};
                sink=new System.Windows.Forms.TextBox{Top=32,Left=4};
                box.Controls.AddRange(new System.Windows.Forms.Control[]{field,sink});
                box.Shown+=delegate {
                    window=box.Handle;
                    edit=field.Handle;
                    other=sink.Handle;
                    sink.Focus();
                    background=new System.Windows.Forms.Form{ShowInTaskbar=false,Width=160,Height=90,Opacity=0.01,Text="Courier focus test 2"};
                    background.Show();
                    background.Activate();
                    opened.Set();
                };
                System.Windows.Forms.Application.Run(box);
            }
        }));
        ui.IsBackground=true;
        ui.SetApartmentState(ApartmentState.STA);
        ui.Start();
        Check(opened.WaitOne(4000),"Fixture did not start");
        try {
            var host=new Host{handle=window,pid=Process.GetCurrentProcess().Id};
            var editor=E.FromHandle(edit);
            Check(GetForegroundWindow()!=host.handle,"Expected a background composer");
            simulateLock=true;
            bool deferred=false;
            try {
                SetEmptyEditor(editor,"background",delegate {return editor;},KeyboardAvailable());
                Check(Value(editor)=="background","Background write failed");
                // The WinForms provider can activate its own window in SetValue.
                // Assert below that Courier never requested focus or keyboard input.
                if(GetForegroundWindow()==host.handle)Console.WriteLine("INFO: SetValue provider activated its own test window");
                box.Invoke(new Action(delegate {field.Clear();}));
                PrepareKeyboard(host,editor,"test","",delegate {throw new Exception("Keyboard path reached");});
            } catch(DesktopRequired) {deferred=true;}
            finally {simulateLock=false;}
            Check(deferred && Value(editor)=="" && Value(E.FromHandle(other))=="","Unsafe locked input");
            Console.WriteLine("PASS: background UIA value verified, locked keyboard path blocked");
            if(!KeyboardAvailable()) {
                Console.WriteLine("SKIP: noninteractive desktop, foreground tests unavailable");
                return;
            }
            box.Invoke(new Action(delegate {sink.Focus();background.Activate();}));
            Thread.Sleep(120);
            Check(GetForegroundWindow()!=host.handle,"Expected background before foreground test");
            // Take focus back from the composer twice, just before typing.
            int attempts=0;
            bool write=PrepareKeyboard(host,editor,"test","",delegate {
                if(++attempts<=2)box.Invoke(new Action(delegate {sink.Focus();}));
                return E.FromHandle(edit);
            });
            Check(write && attempts==3 && Focused(host,editor),"Focus was not recovered");
            Console.WriteLine("PASS: activated background composer and recovered after two focus losses");

            write=PrepareKeyboard(host,editor,"late","",delegate {
                box.Invoke(new Action(delegate {field.Text="late";}));
                return editor;
            });
            Check(!write,"Late UIA value would be duplicated");
            Console.WriteLine("PASS: no typing after delayed SetValue");

            box.Invoke(new Action(delegate {field.Clear();}));
            bool blocked=false;
            try {
                PrepareKeyboard(host,editor,"test","",delegate {
                    box.Invoke(new Action(delegate {field.Text="manual";}));
                    return editor;
                });
            } catch(Fault){blocked=true;}
            Check(blocked && Value(editor)=="manual","Draft overwrite");
            Check(!SameDraftContext(new Frame{stamp="old"},new Frame{stamp="changed"},null),"Accepted a different tab");
            Console.WriteLine("PASS: changed draft and conversation are protected");

            box.Invoke(new Action(delegate {field.Clear();}));
            attempts=0;
            blocked=false;
            try {
                PrepareKeyboard(host,editor,"test","",delegate {
                    attempts++;
                    box.Invoke(new Action(delegate {sink.Focus();}));
                    return editor;
                });
            } catch(Fault){blocked=true;}
            Check(blocked && attempts>0 && attempts<=5 && Value(editor)=="" && Value(E.FromHandle(other))=="","Unsafe input");
            Console.WriteLine("PASS: persistent loss stops before keyboard input");
        } finally {
            box.Invoke(new Action(delegate {background.Close();box.Close();}));
            ui.Join(3000);
        }
    }
}
'@
$refs = @('System.Core','System.Web.Extensions','System.Drawing','System.Windows.Forms')
$refs += @('UIAutomationClient','UIAutomationTypes','WindowsBase') | ForEach-Object {
    Join-Path ([Runtime.InteropServices.RuntimeEnvironment]::GetRuntimeDirectory()) "WPF\$_.dll"
}
$helper = $helper.Replace('static bool KeyboardAvailable() {','static bool KeyboardAvailable() { if(simulateLock)return false;')
$helper = $helper.Replace('static void RequestFocus(E field) {','static void RequestFocus(E field) { if(simulateLock)throw new Exception("Focus requested while locked");')
$helper = $helper.Replace('static void Activate(Host h,bool retry) {','static void Activate(Host h,bool retry) { if(simulateLock)throw new Exception("Activation while locked");')
Add-Type -TypeDefinition ($helper.Replace('partial class CursorWindow {','public partial class CursorWindow {') + [Environment]::NewLine + $tests) -ReferencedAssemblies $refs -Language CSharp
[CursorWindow]::TestFocus()
