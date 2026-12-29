module vfpga_top (
    input  wire        clk,
    input  wire        rst_n,
    input  wire [31:0] addr,
    input  wire [31:0] w_data,
    input  wire        w_en,
    output reg  [31:0] r_data
);
    reg [31:0] reg_tone_freq;
    reg [31:0] reg_xrun_cnt;
    reg [31:0] reg_frames_sent;
    reg [31:0] reg_play_state;

    always @(posedge clk or negedge rst_n) begin
        if (!rst_n) begin
            reg_tone_freq   <= 32'd440;
            reg_xrun_cnt    <= 32'd0;
            reg_frames_sent <= 32'd0;
            reg_play_state  <= 32'd0;
        end else if (w_en) begin
            case (addr)
                32'h40007000: reg_tone_freq   <= w_data;
                32'h40007004: reg_xrun_cnt    <= w_data;
                32'h40007008: reg_frames_sent <= w_data;
                32'h4000700C: reg_play_state  <= w_data;
                default: ;
            endcase
        end
    end

    always @(*) begin
        case (addr)
            32'h40007000: r_data = reg_tone_freq;
            32'h40007004: r_data = reg_xrun_cnt;
            32'h40007008: r_data = reg_frames_sent;
            32'h4000700C: r_data = reg_play_state;
            default:      r_data = 32'hdeadbeef;
        endcase
    end
endmodule
