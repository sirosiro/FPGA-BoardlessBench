module vfpga_top (
    input  wire        clk,
    input  wire        rst_n,
    input  wire [31:0] addr,
    input  wire [31:0] w_data,
    input  wire        w_en,
    output reg  [31:0] r_data
);
    reg [31:0] reg_touch_xy;
    reg [31:0] reg_touch_down;
    reg [31:0] reg_event_cnt;

    always @(posedge clk or negedge rst_n) begin
        if (!rst_n) begin
            reg_touch_xy   <= 32'h00800080;
            reg_touch_down <= 32'h00000000;
            reg_event_cnt  <= 32'h00000000;
        end else if (w_en) begin
            case (addr)
                32'h40007000: reg_touch_xy   <= w_data;
                32'h40007004: reg_touch_down <= w_data;
                32'h40007008: reg_event_cnt  <= w_data;
                default: ;
            endcase
        end
    end

    always @(*) begin
        case (addr)
            32'h40007000: r_data = reg_touch_xy;
            32'h40007004: r_data = reg_touch_down;
            32'h40007008: r_data = reg_event_cnt;
            default:      r_data = 32'hdeadbeef;
        endcase
    end
endmodule
