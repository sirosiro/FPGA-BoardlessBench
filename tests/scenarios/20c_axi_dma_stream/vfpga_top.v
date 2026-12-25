// vfpga_top.v - AXI4-Stream RGB Filter & Geometric Warp IP
// Supports runtime-tunable RGB offsets, rotation, radial lens distortion,
// and vertical keystone correction with periodic AXI4-Stream backpressure.
module vfpga_top (
    input  wire        clk,
    input  wire        rst_n,

    // Standard F-BB MMIO register bus (rgb_filter0 @ 0x40007000)
    input  wire [31:0] addr,
    input  wire [31:0] w_data,
    input  wire        w_en,
    output reg  [31:0] r_data,

    // AXI4-Stream Slave (from AXI DMA MM2S)
    input  wire [31:0] s_axis_tdata,
    input  wire        s_axis_tvalid,
    output wire        s_axis_tready,
    input  wire        s_axis_tlast,

    // AXI4-Stream Master (to AXI DMA S2MM)
    output reg  [31:0] m_axis_tdata,
    output reg         m_axis_tvalid,
    input  wire        m_axis_tready,
    output reg         m_axis_tlast
);
    localparam [11:0] IMG_LAST = 12'd4095;
    localparam [31:0] OOB_PIXEL = 32'h00080C14;

    // Runtime-tunable filter & geometric warp registers
    reg        [7:0]  reg_off_r;
    reg        [7:0]  reg_off_g;
    reg        [7:0]  reg_off_b;
    reg signed [31:0] reg_rot_deg;     // -180..+180 degrees
    reg signed [31:0] reg_distort_k1;  // -128..+127 radial distortion
    reg signed [31:0] reg_keystone;    // -128..+127 vertical keystone
    reg signed [31:0] reg_sharpness;   // -16 (blur)..0..+48 (sharpen)
    reg        [2:0]  reg_mosaic;      // 0..4 (1x1..16x16 block size)

    wire [7:0] clamped_w = (w_data > 32'd255) ? 8'd255 : w_data[7:0];
    wire [2:0] clamped_mosaic = (w_data > 32'd4) ? 3'd4 : w_data[2:0];
    wire warp_en = (reg_rot_deg != 32'sd0) || (reg_distort_k1 != 32'sd0) ||
                   (reg_keystone != 32'sd0) || (reg_sharpness != 32'sd0) ||
                   (reg_mosaic != 3'd0);

    always @(*) begin
        case (addr)
            32'h40007000: r_data = {24'd0, reg_off_r};
            32'h40007004: r_data = {24'd0, reg_off_g};
            32'h40007008: r_data = {24'd0, reg_off_b};
            32'h4000700C: r_data = reg_rot_deg;
            32'h40007010: r_data = reg_distort_k1;
            32'h40007014: r_data = reg_keystone;
            32'h40007018: r_data = reg_sharpness;
            32'h4000701C: r_data = {29'd0, reg_mosaic};
            default:      r_data = 32'hdeadbeef;
        endcase
    end

    // Quarter-wave Q1.10 sine LUT (0..90 deg -> 0..1024)
    function automatic signed [31:0] sin_q1(input integer deg);
        begin
            case (deg)
                0:  sin_q1 = 0;    1:  sin_q1 = 18;   2:  sin_q1 = 36;   3:  sin_q1 = 54;   4:  sin_q1 = 71;
                5:  sin_q1 = 89;   6:  sin_q1 = 107;  7:  sin_q1 = 125;  8:  sin_q1 = 143;  9:  sin_q1 = 160;
                10: sin_q1 = 178;  11: sin_q1 = 195;  12: sin_q1 = 213;  13: sin_q1 = 230;  14: sin_q1 = 248;
                15: sin_q1 = 265;  16: sin_q1 = 282;  17: sin_q1 = 299;  18: sin_q1 = 316;  19: sin_q1 = 333;
                20: sin_q1 = 350;  21: sin_q1 = 367;  22: sin_q1 = 384;  23: sin_q1 = 400;  24: sin_q1 = 416;
                25: sin_q1 = 433;  26: sin_q1 = 449;  27: sin_q1 = 465;  28: sin_q1 = 481;  29: sin_q1 = 496;
                30: sin_q1 = 512;  31: sin_q1 = 527;  32: sin_q1 = 543;  33: sin_q1 = 558;  34: sin_q1 = 573;
                35: sin_q1 = 587;  36: sin_q1 = 602;  37: sin_q1 = 616;  38: sin_q1 = 630;  39: sin_q1 = 644;
                40: sin_q1 = 658;  41: sin_q1 = 672;  42: sin_q1 = 685;  43: sin_q1 = 698;  44: sin_q1 = 711;
                45: sin_q1 = 724;  46: sin_q1 = 737;  47: sin_q1 = 749;  48: sin_q1 = 761;  49: sin_q1 = 773;
                50: sin_q1 = 784;  51: sin_q1 = 796;  52: sin_q1 = 807;  53: sin_q1 = 818;  54: sin_q1 = 828;
                55: sin_q1 = 839;  56: sin_q1 = 849;  57: sin_q1 = 859;  58: sin_q1 = 868;  59: sin_q1 = 878;
                60: sin_q1 = 887;  61: sin_q1 = 896;  62: sin_q1 = 904;  63: sin_q1 = 912;  64: sin_q1 = 920;
                65: sin_q1 = 928;  66: sin_q1 = 935;  67: sin_q1 = 943;  68: sin_q1 = 949;  69: sin_q1 = 956;
                70: sin_q1 = 962;  71: sin_q1 = 968;  72: sin_q1 = 974;  73: sin_q1 = 979;  74: sin_q1 = 984;
                75: sin_q1 = 989;  76: sin_q1 = 994;  77: sin_q1 = 998;  78: sin_q1 = 1002; 79: sin_q1 = 1005;
                80: sin_q1 = 1008; 81: sin_q1 = 1011; 82: sin_q1 = 1014; 83: sin_q1 = 1016; 84: sin_q1 = 1018;
                85: sin_q1 = 1020; 86: sin_q1 = 1022; 87: sin_q1 = 1023; 88: sin_q1 = 1023; 89: sin_q1 = 1024;
                90: sin_q1 = 1024;
                default: sin_q1 = 0;
            endcase
        end
    endfunction

    function automatic signed [31:0] sin_q10(input signed [31:0] deg_in);
        integer d;
        begin
            d = deg_in;
            while (d < 0)    d = d + 360;
            while (d >= 360) d = d - 360;
            if (d <= 90)       sin_q10 = sin_q1(d);
            else if (d <= 180) sin_q10 = sin_q1(180 - d);
            else if (d <= 270) sin_q10 = -sin_q1(d - 180);
            else               sin_q10 = -sin_q1(360 - d);
        end
    endfunction

    function automatic signed [31:0] cos_q10(input signed [31:0] deg_in);
        begin
            cos_q10 = sin_q10(deg_in + 32'sd90);
        end
    endfunction

    function automatic [31:0] apply_rgb_filter(
        input [31:0] px,
        input [7:0]  off_r,
        input [7:0]  off_g,
        input [7:0]  off_b
    );
        reg [7:0] a;
        reg [8:0] sr, sg, sb;
        reg [7:0] rr, gg, bb;
        begin
            a  = px[31:24];
            sr = {1'b0, px[23:16]} + {1'b0, off_r};
            sg = {1'b0, px[15:8]}  + {1'b0, off_g};
            sb = {1'b0, px[7:0]}   + {1'b0, off_b};
            rr = (sr > 9'd255) ? 8'd255 : sr[7:0];
            gg = (sg > 9'd255) ? 8'd255 : sg[7:0];
            bb = (sb > 9'd255) ? 8'd255 : sb[7:0];
            apply_rgb_filter = {a, rr, gg, bb};
        end
    endfunction

    // Periodic backpressure generator: stalls 1 cycle out of every 4 cycles
    reg [1:0] bp_cnt;
    wire bp_stall = (bp_cnt == 2'b11);

    // 2-phase BRAM frame buffer for geometric warp (64x64 XRGB32)
    reg [31:0] frame_buf [0:4095];
    reg        warp_emit;
    reg [11:0] wr_idx;
    reg [11:0] rd_idx;

    wire stream_can_accept = (!m_axis_tvalid || m_axis_tready) && !bp_stall;
    wire warp_can_accept   = !warp_emit && !bp_stall;
    assign s_axis_tready   = warp_en ? warp_can_accept : stream_can_accept;

    // Combinational inverse-warp coordinate lookup for rd_idx (x = rd_idx[5:0], y = rd_idx[11:6])
    wire signed [31:0] out_x = {26'd0, rd_idx[5:0]};
    wire signed [31:0] out_y = {26'd0, rd_idx[11:6]};
    wire signed [31:0] dx0   = out_x - 32'sd32;
    wire signed [31:0] dy0   = out_y - 32'sd32;

    // 1. Vertical Keystone (trapezoid, zero division)
    wire signed [31:0] ks_scale = 32'sd1024 + ((reg_keystone * dy0) >>> 2);
    wire signed [31:0] dx1      = (dx0 * ks_scale) >>> 10;
    wire signed [31:0] dy1      = dy0;

    // 2. Inverse Rotation (Q1.10 sin/cos LUT)
    wire signed [31:0] c_q = cos_q10(reg_rot_deg);
    wire signed [31:0] s_q = sin_q10(reg_rot_deg);
    wire signed [31:0] dx2 = (dx1 * c_q + dy1 * s_q) >>> 10;
    wire signed [31:0] dy2 = (-dx1 * s_q + dy1 * c_q) >>> 10;

    // 3. Radial Lens Distortion (1st-order barrel / pincushion)
    wire signed [31:0] r2      = dx2 * dx2 + dy2 * dy2;
    wire signed [31:0] d_scale = 32'sd1024 + ((reg_distort_k1 * r2) >>> 8);
    wire signed [31:0] src_u   = 32'sd32 + ((dx2 * d_scale) >>> 10);
    wire signed [31:0] src_v   = 32'sd32 + ((dy2 * d_scale) >>> 10);

    wire in_bounds = (src_u >= 32'sd0) && (src_u < 32'sd64) &&
                     (src_v >= 32'sd0) && (src_v < 32'sd64);

    // 4. Mosaic quantization mask (0:1x1, 1:2x2, 2:4x4, 3:8x8, 4:16x16)
    wire [5:0] m_mask = (reg_mosaic == 3'd0) ? 6'b111111 :
                        (reg_mosaic == 3'd1) ? 6'b111110 :
                        (reg_mosaic == 3'd2) ? 6'b111100 :
                        (reg_mosaic == 3'd3) ? 6'b111000 : 6'b110000;
    wire [5:0] mu = src_u[5:0] & m_mask;
    wire [5:0] mv = src_v[5:0] & m_mask;
    wire [11:0] fb_addr = {mv, mu};

    // 5. 4-neighbor Laplacian sharpness / blur helper
    function automatic [7:0] sharp_ch(
        input [7:0] c,
        input [7:0] l,
        input [7:0] r,
        input [7:0] u,
        input [7:0] d,
        input signed [31:0] gain
    );
        reg [9:0] sum4;
        reg signed [31:0] c_s;
        reg signed [31:0] avg4;
        reg signed [31:0] diff;
        reg signed [31:0] out_v;
        begin
            sum4  = ({2'b00, l} + {2'b00, r} + {2'b00, u} + {2'b00, d}) >> 2;
            c_s   = {24'd0, c};
            avg4  = {22'd0, sum4};
            diff  = c_s - avg4;
            out_v = c_s + ((gain * diff) >>> 4);
            if (out_v < 32'sd0)        sharp_ch = 8'd0;
            else if (out_v > 32'sd255) sharp_ch = 8'd255;
            else                       sharp_ch = out_v[7:0];
        end
    endfunction

    wire [5:0] nu_l = (mu == 6'd0)  ? 6'd0  : (mu - 6'd1);
    wire [5:0] nu_r = (mu == 6'd63) ? 6'd63 : (mu + 6'd1);
    wire [5:0] nv_u = (mv == 6'd0)  ? 6'd0  : (mv - 6'd1);
    wire [5:0] nv_d = (mv == 6'd63) ? 6'd63 : (mv + 6'd1);

    wire [31:0] px_c = in_bounds ? frame_buf[fb_addr]           : OOB_PIXEL;
    wire [23:0] px_l = in_bounds ? frame_buf[{mv, nu_l}][23:0]  : OOB_PIXEL[23:0];
    wire [23:0] px_r = in_bounds ? frame_buf[{mv, nu_r}][23:0]  : OOB_PIXEL[23:0];
    wire [23:0] px_u = in_bounds ? frame_buf[{nv_u, mu}][23:0]  : OOB_PIXEL[23:0];
    wire [23:0] px_d = in_bounds ? frame_buf[{nv_d, mu}][23:0]  : OOB_PIXEL[23:0];

    wire [31:0] sharp_px = (in_bounds && reg_sharpness != 32'sd0) ? {
        px_c[31:24],
        sharp_ch(px_c[23:16], px_l[23:16], px_r[23:16], px_u[23:16], px_d[23:16], reg_sharpness),
        sharp_ch(px_c[15:8],  px_l[15:8],  px_r[15:8],  px_u[15:8],  px_d[15:8],  reg_sharpness),
        sharp_ch(px_c[7:0],   px_l[7:0],   px_r[7:0],   px_u[7:0],   px_d[7:0],   reg_sharpness)
    } : px_c;

    wire [31:0] warped_out_px = apply_rgb_filter(sharp_px, reg_off_r, reg_off_g, reg_off_b);
    wire [31:0] stream_out_px = apply_rgb_filter(s_axis_tdata, reg_off_r, reg_off_g, reg_off_b);

    always @(posedge clk or negedge rst_n) begin
        if (!rst_n) begin
            reg_off_r      <= 8'd64;
            reg_off_g      <= 8'd24;
            reg_off_b      <= 8'd8;
            reg_rot_deg    <= 32'sd0;
            reg_distort_k1 <= 32'sd0;
            reg_keystone   <= 32'sd0;
            reg_sharpness  <= 32'sd0;
            reg_mosaic     <= 3'd0;
            bp_cnt         <= 2'd0;
            warp_emit      <= 1'b0;
            wr_idx         <= 12'd0;
            rd_idx         <= 12'd0;
            m_axis_tdata   <= 32'd0;
            m_axis_tvalid  <= 1'b0;
            m_axis_tlast   <= 1'b0;
        end else begin
            if (w_en) begin
                case (addr)
                    32'h40007000: reg_off_r      <= clamped_w;
                    32'h40007004: reg_off_g      <= clamped_w;
                    32'h40007008: reg_off_b      <= clamped_w;
                    32'h4000700C: reg_rot_deg    <= $signed(w_data);
                    32'h40007010: reg_distort_k1 <= $signed(w_data);
                    32'h40007014: reg_keystone   <= $signed(w_data);
                    32'h40007018: reg_sharpness  <= $signed(w_data);
                    32'h4000701C: reg_mosaic     <= clamped_mosaic;
                    default: ;
                endcase
            end

            bp_cnt <= bp_cnt + 2'd1;

            if (!warp_en) begin
                // Identity geometry: 1-stage streaming RGB filter
                warp_emit <= 1'b0;
                wr_idx    <= 12'd0;
                rd_idx    <= 12'd0;
                if (stream_can_accept && s_axis_tvalid) begin
                    m_axis_tdata  <= stream_out_px;
                    m_axis_tvalid <= 1'b1;
                    m_axis_tlast  <= s_axis_tlast;
                end else if (m_axis_tready && m_axis_tvalid) begin
                    m_axis_tvalid <= 1'b0;
                    m_axis_tlast  <= 1'b0;
                end
            end else if (!warp_emit) begin
                // Phase 1: Load 64x64 frame into BRAM frame buffer
                if (m_axis_tready && m_axis_tvalid) begin
                    m_axis_tvalid <= 1'b0;
                    m_axis_tlast  <= 1'b0;
                end
                if (warp_can_accept && s_axis_tvalid) begin
                    frame_buf[wr_idx] <= s_axis_tdata;
                    if (s_axis_tlast || wr_idx == IMG_LAST) begin
                        wr_idx    <= 12'd0;
                        rd_idx    <= 12'd0;
                        warp_emit <= 1'b1;
                    end else begin
                        wr_idx <= wr_idx + 12'd1;
                    end
                end
            end else begin
                // Phase 2: Emit warped + RGB-filtered 64x64 frame
                if (!m_axis_tvalid || m_axis_tready) begin
                    m_axis_tdata  <= warped_out_px;
                    m_axis_tvalid <= 1'b1;
                    m_axis_tlast  <= (rd_idx == IMG_LAST);
                    if (rd_idx == IMG_LAST) begin
                        rd_idx    <= 12'd0;
                        warp_emit <= 1'b0;
                    end else begin
                        rd_idx <= rd_idx + 12'd1;
                    end
                end
            end
        end
    end
endmodule
