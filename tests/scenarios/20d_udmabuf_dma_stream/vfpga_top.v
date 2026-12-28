// vfpga_top.v - Minimal AXI4-Stream 32-bit XOR IP for u-dma-buf + AXI DMA verification
module vfpga_top (
    input  wire        clk,
    input  wire        rst_n,

    // Standard F-BB MMIO register bus (xor_ctrl0 @ 0x40007000)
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
    reg [31:0] reg_xor_mask;

    assign s_axis_tready = !m_axis_tvalid || m_axis_tready;

    always @(*) begin
        case (addr)
            32'h40007000: r_data = reg_xor_mask;
            default:      r_data = 32'hdeadbeef;
        endcase
    end

    always @(posedge clk or negedge rst_n) begin
        if (!rst_n) begin
            reg_xor_mask  <= 32'h00000000;
            m_axis_tdata  <= 32'h00000000;
            m_axis_tvalid <= 1'b0;
            m_axis_tlast  <= 1'b0;
        end else begin
            if (w_en && addr == 32'h40007000) begin
                reg_xor_mask <= w_data;
            end
            if (s_axis_tvalid && s_axis_tready) begin
                m_axis_tdata  <= s_axis_tdata ^ reg_xor_mask;
                m_axis_tvalid <= 1'b1;
                m_axis_tlast  <= s_axis_tlast;
            end else if (m_axis_tvalid && m_axis_tready) begin
                m_axis_tvalid <= 1'b0;
                m_axis_tlast  <= 1'b0;
            end
        end
    end
endmodule
