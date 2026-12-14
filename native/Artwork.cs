using System;
using System.IO;
using System.Windows;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using System.Collections.Generic;
using Path = System.IO.Path;

class Artwork {
    static Color C(string hex) { return (Color)ColorConverter.ConvertFromString("#" + hex); }
    static Brush B(string hex) { return new SolidColorBrush(C(hex)); }
    static DrawingContext d;
    static void Shape(Brush brush,string data) { d.DrawGeometry(brush,null,Geometry.Parse(data)); }
    static void Spark(double x,double y,double r,string color) {
        d.PushTransform(new TranslateTransform(x,y));
        d.PushTransform(new ScaleTransform(r/50,r/50));
        Shape(B(color),"M0,-50 C7,-15 15,-7 50,0 C15,7 7,15 0,50 C-7,15 -15,7 -50,0 C-15,-7 -7,-15 0,-50 Z");
        d.Pop();d.Pop();
    }
    static void Logo() {
        var bg = new LinearGradientBrush(C("9275FF"), C("3731CC"),65);
        bg.GradientStops.Add(new GradientStop(C("6355F6"),.45));
        d.DrawRoundedRectangle(bg,null,new Rect(4,4,248,248),62,62);
        Shape(new LinearGradientBrush(C("0059B3FF"),C("DA45CFFF"),45),"M4,164 Q90,232 252,110 L252,190 Q252,252 190,252 L66,252 Q4,252 4,190 Z");
        var pen = new Pen(Brushes.White,29) { StartLineCap=PenLineCap.Round, EndLineCap=PenLineCap.Round, LineJoin=PenLineJoin.Round };
        d.DrawGeometry(null,pen,Geometry.Parse("M66,76 L122,130 66,184"));
        d.DrawLine(pen,new Point(139,184),new Point(192,184));
        Spark(179,86,47,"FFFFFF");
    }
    static void Banner() {
        var bg = new LinearGradientBrush(C("5141DF"),C("506DF7"),12);
        bg.GradientStops.Add(new GradientStop(C("7253F4"),0.53));
        d.DrawRectangle(bg,null,new Rect(0,0,680,122));
        Shape(new LinearGradientBrush(C("0AFFFFFF"),C("AA5ACBFE"),45),
          "M180,155 C350,150 405,-60 548,20 S710,34 751,0 L740,160 Z");
        Shape(new LinearGradientBrush(C("00DAD6FF"),C("AAAC9EFF"),30),
          "M45,130 C251,140 335,6 459,61 S591,119 720,18 L720,140 Z");
        Shape(new LinearGradientBrush(C("022D18AD"),C("A83622BF"),55),
          "M73,150 C311,98 340,24 495,96 S665,49 750,90 L750,180 Z");
        for (int i=0;i<33;i++) {
            double t=i/32.0;
            var g=new StreamGeometry();
            using (var c=g.Open()) {
               c.BeginFigure(new Point(90,135+t*27),false,false);
               c.BezierTo(new Point(251+t*59,158-t*63),new Point(351+t*34,-6+t*124),new Point(472,73+t*35),true,false);
               c.BezierTo(new Point(594,152-t*88),new Point(618,-37-t*54),new Point(750,9+t*44),true,false);
            }
            var ink=new LinearGradientBrush(C("00FFFFFF"),C("76FFFFFF"),0);
            ink.GradientStops.Add(new GradientStop(C("29FFFFFF"),.4));
            d.DrawGeometry(null,new Pen(ink,.65),g);
        }
        var shade = new LinearGradientBrush(C("00432CBC"),C("CC352CC3"),0);
        shade.GradientStops.Add(new GradientStop(C("00432CBC"),.66));
        shade.GradientStops.Add(new GradientStop(C("9B352CC3"),.82));
        d.DrawRectangle(shade,null,new Rect(0,0,680,122));
        Spark(452,45,23,"FCFFFFFF"); Spark(480,28,8,"D5FFFFFF"); Spark(425,62,7,"CDFFFFFF");
        Spark(358,33,4,"B0FFFFFF"); Spark(529,86,5,"BBFFFFFF");
        Spark(388,97,4,"B0FFFFFF");
    }
    static byte[] Draw(int width, int height, bool logo) {
        var v=new DrawingVisual();
        using(d=v.RenderOpen()){
            d.PushTransform(new ScaleTransform(width/(logo?256.0:680.0),height/(logo?256.0:122.0)));
            if(logo) Logo(); else Banner();
            d.Pop();
        }
        var bitmap=new RenderTargetBitmap(width,height,96,96,PixelFormats.Pbgra32);
        bitmap.Render(v);
        var png=new PngBitmapEncoder(); png.Frames.Add(BitmapFrame.Create(bitmap));
        using(var mem=new MemoryStream()){png.Save(mem);return mem.ToArray();}
    }
    [STAThread]
    static void Main(){
        File.WriteAllBytes("native/banner.png",Draw(2040,366,false));
        File.WriteAllBytes("native/mark.png",Draw(256,256,true));
        int[] sizes={16,20,24,32,40,48,64,96,128,256};
        using(var w=new BinaryWriter(File.Create("native/PromptX.ico"))){
            w.Write((ushort)0);w.Write((ushort)1);w.Write((ushort)sizes.Length);
            var images=new List<byte[]>(); int offset=6+16*sizes.Length;
            foreach(int size in sizes) {
                byte[] img=Draw(size,size,true); images.Add(img);
                w.Write((byte)size); w.Write((byte)size); w.Write((ushort)0);
                w.Write((ushort)1); w.Write((ushort)32); w.Write(img.Length); w.Write(offset);
                offset+=img.Length;
            }
            foreach(byte[] img in images)w.Write(img);
        }
    }
}
